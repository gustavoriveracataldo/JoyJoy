//! Un amigo conectado: valida sus mensajes contra sus permisos y los aplica.

use super::{Active, PadState, Pads, Perms, Rumble, backend::Desk, keymap, pads::RumbleOut, parse_pad, recent};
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
    name: String,
    perms: Perms,
    shared: Shared,
    /// Canal de vuelta hacia la app del amigo (vibración, número de jugador, avisos).
    out: Out,
    /// Mandos que el amigo tiene enchufados, tenga o no permiso para usarlos ahora.
    plugged: BTreeSet<u8>,
    /// Lo último que se le informó: número de jugador de cada mando y si tiene la mesa abierta.
    slots: BTreeMap<u8, u8>,
    table: bool,
    seen: u64,
    last: HashMap<u8, (u16, Instant, PadState)>,
    keys: HashSet<&'static keymap::Key>,
    buttons: HashSet<u8>,
    /// Última vez que llegó algo de su teclado y de su mouse.
    typed: Option<Instant>,
    pointed: Option<Instant>,
    active: Active,
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Ctl {
    Pad { i: u8, on: bool },
    /// Abrir o cerrar la mesa para cambiar de puesto.
    Table { #[serde(default)] open: Option<bool> },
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
    pub fn new(identity: &str, name: &str, perms: Perms, shared: Shared, out: Out) -> Self {
        let mut guest = Guest {
            identity: identity.into(),
            name: name.into(),
            perms,
            shared,
            out,
            plugged: BTreeSet::new(),
            slots: BTreeMap::new(),
            table: false,
            seen: 0,
            last: HashMap::new(),
            keys: HashSet::new(),
            buttons: HashSet::new(),
            typed: None,
            pointed: None,
            active: Active::default(),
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
        if perms.gamepad != before.gamepad {
            for i in self.plugged.clone() {
                if perms.gamepad { self.claim(i) } else { self.unclaim(i, false) }
            }
        }
        self.sync();
    }

    fn claim(&mut self, i: u8) {
        let out = self.out.clone();
        let rumble: RumbleOut = Arc::new(move |r: Rumble| out(json!({"t": "rumble", "i": i, "s": r.strong, "w": r.weak, "ms": r.ms}).to_string()));
        let result = self.shared.pads.lock().unwrap().claim(&self.identity, i, &self.name, rumble);
        if let Err(e) = result {
            (self.out)(json!({"t": "notice", "text": e}).to_string());
        }
    }

    /// Este PC ya puede crear mandos: se vuelven a enchufar los que no se pudo antes.
    pub fn retry(&mut self) {
        for i in self.plugged.clone() {
            if self.perms.gamepad && !self.slots.contains_key(&i) {
                self.claim(i);
            }
        }
        self.prepare_desk();
    }

    fn unclaim(&mut self, i: u8, hold: bool) {
        self.last.remove(&i);
        self.shared.pads.lock().unwrap().release(&self.identity, i, hold);
    }

    /// Informa los números de jugador y la mesa, si algo cambió. Devuelve `true` si cambiaron los números.
    fn sync(&mut self) -> bool {
        let (slots, view) = {
            let pads = self.shared.pads.lock().unwrap();
            if pads.version() == self.seen {
                return false;
            }
            self.seen = pads.version();
            let open = pads.table_open();
            (pads.seats_of(&self.identity), (open || self.table).then(|| (open, pads.view(&self.identity))))
        };
        if let Some((open, view)) = view {
            if open && !self.table {
                self.release_desk();
            }
            self.table = open;
            (self.out)(view.to_string());
        }
        if slots == self.slots {
            return false;
        }
        for i in 0..MAX_PADS_PER_GUEST {
            if slots.get(&i) != self.slots.get(&i) {
                (self.out)(json!({"t": "slot", "i": i, "n": slots.get(&i)}).to_string());
            }
        }
        self.slots = slots;
        true
    }

    /// Mensaje de control. Devuelve `true` si cambiaron los números de jugador.
    pub fn on_ctl(&mut self, text: &str) -> bool {
        match serde_json::from_str(text) {
            Ok(Ctl::Pad { i, on }) if i < MAX_PADS_PER_GUEST => {
                if on {
                    self.plugged.insert(i);
                    if self.perms.gamepad {
                        self.claim(i);
                    }
                } else {
                    self.plugged.remove(&i);
                    self.unclaim(i, true);
                }
            }
            // Solo quien juega con mando puede pedir el cambio.
            Ok(Ctl::Table { open }) if !self.slots.is_empty() => self.shared.pads.lock().unwrap().set_table(&self.name, open),
            _ => {}
        }
        self.sync()
    }

    pub fn on_pad(&mut self, packet: &[u8]) {
        let Some((i, seq, state)) = parse_pad(packet) else { return };
        if !self.perms.gamepad || !self.plugged.contains(&i) {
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
        // Con la mesa abierta nada llega al juego, salvo soltar lo que ya estaba presionado.
        if self.table && !matches!(msg, Input::Release | Input::Key { d: false, .. } | Input::Button { d: false, .. }) {
            return;
        }
        let mut desk = self.shared.desk.lock().unwrap();
        let Some(desk) = desk.as_mut() else { return };
        match msg {
            Input::Key { .. } if self.perms.keyboard => self.typed = Some(Instant::now()),
            Input::Button { .. } | Input::Move { .. } | Input::Wheel { .. } if self.perms.mouse => self.pointed = Some(Instant::now()),
            _ => {}
        }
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

    /// Llamar varias decenas de veces por segundo: suelta los botones de quien dejó de responder e informa los cambios.
    /// Devuelve `true` si cambiaron los números de jugador.
    pub fn tick(&mut self) -> bool {
        for (i, (_, at, state)) in &mut self.last {
            if *state != PadState::default() && at.elapsed() > SILENCE {
                *state = PadState::default();
                self.shared.pads.lock().unwrap().apply(&self.identity, *i, *state);
            }
        }
        self.sync()
    }

    /// Lo que está usando ahora, si cambió desde la última vez que se preguntó.
    pub fn activity(&mut self) -> Option<Active> {
        let active = Active {
            gamepad: self.shared.pads.lock().unwrap().in_use(&self.identity),
            keyboard: !self.keys.is_empty() || recent(self.typed),
            mouse: !self.buttons.is_empty() || recent(self.pointed),
        };
        (active != std::mem::replace(&mut self.active, active)).then_some(active)
    }

    /// Fin de la sesión. Con `forget` no se guarda el puesto.
    pub fn close(&mut self, forget: bool) {
        self.release_desk();
        for i in std::mem::take(&mut self.plugged) {
            self.shared.pads.lock().unwrap().release(&self.identity, i, !forget);
        }
        self.slots.clear();
        self.last.clear();
    }
}

impl Drop for Guest {
    fn drop(&mut self) {
        self.close(false);
    }
}
