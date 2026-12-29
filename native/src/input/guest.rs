//! Un amigo conectado: valida sus mensajes contra sus permisos y los aplica.

use super::{PadState, Pads, Perms, Rumble, backend::Desk, keymap, parse_pad};
use serde::Deserialize;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_PADS_PER_GUEST: u8 = 4;
/// Quien envía repite el estado cada 250 ms. Si calla más que esto, se sueltan los botones.
const SILENCE: Duration = Duration::from_millis(1500);

/// Dispositivos compartidos por todos los amigos conectados.
#[derive(Clone, Default)]
pub struct Shared {
    pub pads: Arc<Mutex<Pads>>,
    desk: Arc<Mutex<Option<Desk>>>,
}

pub type Out = Arc<dyn Fn(String) + Send + Sync>;

pub struct Guest {
    identity: String,
    perms: Perms,
    shared: Shared,
    /// Canal de vuelta hacia la app del amigo (vibración, número de jugador, avisos).
    out: Out,
    /// Mandos que el amigo tiene enchufados, tenga o no permiso para usarlos ahora.
    plugged: BTreeSet<u8>,
    slots: BTreeMap<u8, u8>,
    last: HashMap<u8, (u16, Instant, PadState)>,
    keys: HashSet<&'static keymap::Key>,
    buttons: HashSet<u8>,
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Ctl {
    Pad { i: u8, on: bool },
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Input {
    /// Tecla, por posición física (`KeyboardEvent.code`).
    Key { c: String, d: bool },
    Button { b: u8, d: bool },
    Move { x: i32, y: i32 },
    /// Rueda, en pasos; positivo es hacia abajo y hacia la derecha.
    Wheel { x: i32, y: i32 },
    /// La ventana del amigo perdió el foco: soltar todo.
    Release,
}

impl Guest {
    pub fn new(identity: &str, perms: Perms, shared: Shared, out: Out) -> Self {
        let mut guest = Guest {
            identity: identity.into(),
            perms,
            shared,
            out,
            plugged: BTreeSet::new(),
            slots: BTreeMap::new(),
            last: HashMap::new(),
            keys: HashSet::new(),
            buttons: HashSet::new(),
        };
        guest.prepare_desk();
        guest
    }

    pub fn slots(&self) -> Vec<u8> {
        self.slots.values().copied().collect()
    }

    /// Crea teclado y mouse virtuales por adelantado: el sistema tarda un instante en reconocerlos.
    fn prepare_desk(&mut self) {
        if self.perms.keyboard || self.perms.mouse {
            let mut desk = self.shared.desk.lock().unwrap();
            if desk.is_none() {
                match Desk::open() {
                    Ok(d) => *desk = Some(d),
                    Err(e) => (self.out)(json!({"t": "notice", "text": e}).to_string()),
                }
            }
        }
    }

    pub fn set_perms(&mut self, perms: Perms) {
        let before = std::mem::replace(&mut self.perms, perms);
        if before.keyboard && !perms.keyboard || before.mouse && !perms.mouse {
            self.release_desk();
        }
        self.prepare_desk();
        for i in self.plugged.clone() {
            if perms.gamepad { self.claim(i) } else { self.unclaim(i, false) }
        }
    }

    fn claim(&mut self, i: u8) {
        if self.slots.contains_key(&i) {
            return;
        }
        match self.shared.pads.lock().unwrap().claim(&self.identity, i) {
            Ok((number, rumble)) => {
                let out = self.out.clone();
                rumble.set(Some(Box::new(move |r: Rumble| {
                    out(json!({"t": "rumble", "i": i, "s": r.strong, "w": r.weak, "ms": r.ms}).to_string())
                })));
                self.slots.insert(i, number);
                (self.out)(json!({"t": "slot", "i": i, "n": number}).to_string());
            }
            Err(e) => (self.out)(json!({"t": "notice", "text": e}).to_string()),
        }
    }

    fn unclaim(&mut self, i: u8, hold: bool) {
        self.last.remove(&i);
        if self.slots.remove(&i).is_some() {
            self.shared.pads.lock().unwrap().release(&self.identity, i, hold);
            (self.out)(json!({"t": "slot", "i": i, "n": null}).to_string());
        }
    }

    /// Mensaje de control. Devuelve `true` si cambiaron los números de jugador.
    pub fn on_ctl(&mut self, text: &str) -> bool {
        let Ok(Ctl::Pad { i, on }) = serde_json::from_str(text) else { return false };
        if i >= MAX_PADS_PER_GUEST {
            return false;
        }
        let before = self.slots();
        if on {
            self.plugged.insert(i);
            if self.perms.gamepad {
                self.claim(i);
            }
        } else {
            self.plugged.remove(&i);
            self.unclaim(i, true);
        }
        before != self.slots()
    }

    pub fn on_pad(&mut self, packet: &[u8]) {
        let Some((i, seq, state)) = parse_pad(packet) else { return };
        if !self.perms.gamepad || !self.slots.contains_key(&i) {
            return;
        }
        if let Some((last, _, _)) = self.last.get(&i) {
            // El canal no garantiza el orden: se ignora lo que llega atrasado.
            if seq.wrapping_sub(*last) as i16 <= 0 {
                return;
            }
        }
        self.last.insert(i, (seq, Instant::now(), state));
        self.shared.pads.lock().unwrap().apply(&self.identity, i, state);
    }

    pub fn on_input(&mut self, text: &str) {
        let Ok(msg) = serde_json::from_str::<Input>(text) else { return };
        let mut desk = self.shared.desk.lock().unwrap();
        let Some(desk) = desk.as_mut() else { return };
        match msg {
            Input::Key { c, d } if self.perms.keyboard => {
                let Some(key) = keymap::find(&c) else { return };
                if d { self.keys.insert(key) } else { self.keys.remove(key) };
                desk.key(key, d);
            }
            Input::Button { b, d } if self.perms.mouse && b < 5 => {
                if d { self.buttons.insert(b) } else { self.buttons.remove(&b) };
                desk.button(b, d);
            }
            Input::Move { x, y } if self.perms.mouse => desk.motion(x.clamp(-4000, 4000), y.clamp(-4000, 4000)),
            Input::Wheel { x, y } if self.perms.mouse => desk.wheel(x.clamp(-20, 20), y.clamp(-20, 20)),
            Input::Release => {
                self.keys.drain().for_each(|k| desk.key(k, false));
                self.buttons.drain().for_each(|b| desk.button(b, false));
            }
            _ => {}
        }
    }

    fn release_desk(&mut self) {
        if let Some(desk) = self.shared.desk.lock().unwrap().as_mut() {
            self.keys.drain().for_each(|k| desk.key(k, false));
            self.buttons.drain().for_each(|b| desk.button(b, false));
        }
    }

    /// Llamar un par de veces por segundo: suelta los botones de quien dejó de responder.
    pub fn tick(&mut self) {
        for (i, (_, at, state)) in &mut self.last {
            if *state != PadState::default() && at.elapsed() > SILENCE {
                *state = PadState::default();
                self.shared.pads.lock().unwrap().apply(&self.identity, *i, *state);
            }
        }
    }

    /// Fin de la sesión. Con `forget` no se guarda el puesto.
    pub fn close(&mut self, forget: bool) {
        self.release_desk();
        for i in std::mem::take(&mut self.slots).into_keys() {
            self.shared.pads.lock().unwrap().release(&self.identity, i, !forget);
        }
        self.plugged.clear();
        self.last.clear();
    }
}

impl Drop for Guest {
    fn drop(&mut self) {
        self.close(false);
    }
}
