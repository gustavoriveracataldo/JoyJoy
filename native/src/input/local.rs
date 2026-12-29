//! El mando de quien está frente a este PC (Linux).
//!
//! Para poder cambiarlo de puesto se toma en exclusiva y se entrega al juego a través de un mando virtual,
//! igual que los de los amigos. Al soltarlo vuelve a funcionar directo.

use super::pads::RumbleOut;
use super::{LOCAL, PadState, Rumble, Shared, button};
use evdev::{AbsoluteAxisCode as Abs, Device, EventSummary, FFEffect, FFEffectCode, FFEffectData, FFEffectKind, FFReplay, FFTrigger, KeyCode, SynchronizationCode};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::task::JoinSet;

/// Steam y los juegos leen estos mandos por otra vía, así que tomarlos en exclusiva no los esconde.
const DIRECT: [(&str, &str); 3] = [("054c", "PlayStation"), ("057e", "Nintendo"), ("28de", "Steam")];

/// Mientras exista, los mandos de este PC participan en la mesa.
pub struct Local {
    shared: Shared,
    stopped: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl Local {
    pub fn start(shared: Shared) -> Self {
        let stopped = Arc::new(AtomicBool::new(false));
        let task = tokio::spawn(scan(shared.clone(), stopped.clone()));
        Local { shared, stopped, task }
    }
}
impl Drop for Local {
    fn drop(&mut self) {
        let mut pads = self.shared.pads.lock().unwrap();
        self.stopped.store(true, Ordering::Relaxed);
        self.task.abort();
        pads.release_all(LOCAL);
        pads.set_note(None);
    }
}

enum Found {
    Pad,
    /// Es un mando, pero no se puede manejar: de qué marca es.
    Direct(&'static str),
    Other,
}

/// ¿Es un mando de verdad? Se mira en /sys, sin abrirlo.
fn examine(sys: &Path) -> Found {
    let read = |file: &str| std::fs::read_to_string(sys.join("device").join(file)).unwrap_or_default();
    let has = |file: &str, bit: u16| {
        // Palabras de 64 bits en hexadecimal, la más significativa primero.
        let bits = read(file);
        let word = bits.split_whitespace().rev().nth(bit as usize / 64).and_then(|w| u64::from_str_radix(w, 16).ok());
        word.is_some_and(|w| w >> (bit % 64) & 1 == 1)
    };
    if !has("capabilities/key", KeyCode::BTN_SOUTH.0) || !has("capabilities/abs", Abs::ABS_X.0) {
        return Found::Other;
    }
    // Las pruebas solo pueden tocar los mandos que ellas mismas crean.
    if let Ok(only) = std::env::var("JOYJOY_LOCAL_PADS") {
        return if !only.is_empty() && read("name").trim() == only { Found::Pad } else { Found::Other };
    }
    // Los virtuales son de JoyJoy, de Steam o de otro programa que ya se ocupa de ellos.
    if std::fs::canonicalize(sys).is_ok_and(|p| p.to_string_lossy().contains("/devices/virtual/input/")) {
        return Found::Other;
    }
    match DIRECT.iter().find(|(vendor, _)| read("device/id/vendor").trim() == *vendor || read("id/vendor").trim() == *vendor) {
        Some((_, brand)) => Found::Direct(brand),
        None => Found::Pad,
    }
}

async fn scan(shared: Shared, stopped: Arc<AtomicBool>) {
    let mut seen: HashSet<OsString> = HashSet::new();
    let mut brands: HashMap<OsString, &str> = HashMap::new();
    let mut used: HashSet<u8> = HashSet::new();
    let mut pads = JoinSet::new();
    loop {
        let present: Vec<_> = std::fs::read_dir("/sys/class/input").into_iter().flatten().flatten().collect();
        let names: HashSet<OsString> = present.iter().map(|e| e.file_name()).filter(|n| n.to_string_lossy().starts_with("event")).collect();
        seen.retain(|n| names.contains(n));
        brands.retain(|n, _| names.contains(n));
        for entry in present.iter().filter(|e| names.contains(&e.file_name())) {
            let name = entry.file_name();
            if seen.contains(&name) {
                continue;
            }
            match examine(&entry.path()) {
                Found::Pad => {
                    // udev tarda un instante en conceder el permiso: si falla, se intenta en la próxima vuelta.
                    let node = Path::new("/dev/input").join(&name);
                    let Ok(device) = Device::open(&node) else { continue };
                    let index = (0..=u8::MAX).find(|i| !used.contains(i)).unwrap_or(0);
                    used.insert(index);
                    pads.spawn(run(device, node, index, shared.clone(), stopped.clone()));
                }
                Found::Direct(brand) => drop(brands.insert(name.clone(), brand)),
                Found::Other => {}
            }
            seen.insert(name);
        }
        let note = brands.values().next().map(|brand| format!("Tu mando de {brand} no puede cambiar de puesto: los juegos lo leen directamente. Sí funcionan los de Xbox y compatibles."));
        shared.pads.lock().unwrap().set_note(note);
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            Some(ended) = pads.join_next() => if let Ok(index) = ended { used.remove(&index); }
        }
    }
}

/// Lleva los mandos distintos a la forma de `PadState`.
struct Layout {
    range: HashMap<u16, (i32, i32)>,
    right: (Abs, Abs),
    triggers: Option<(Abs, Abs)>,
    buttons: &'static [(u16, KeyCode)],
}

impl Layout {
    fn new(range: HashMap<u16, (i32, i32)>, has_key: impl Fn(KeyCode) -> bool) -> Self {
        let has = |a: Abs| range.contains_key(&a.0);
        // Los de Xbox por Bluetooth informan los gatillos como freno y acelerador, y a veces el stick derecho en Z y RZ.
        let right = if has(Abs::ABS_RX) { (Abs::ABS_RX, Abs::ABS_RY) } else { (Abs::ABS_Z, Abs::ABS_RZ) };
        let triggers = [(Abs::ABS_BRAKE, Abs::ABS_GAS), (Abs::ABS_Z, Abs::ABS_RZ)].into_iter().find(|t| has(t.0) && *t != right);
        let in_order = has_key(KeyCode::BTN_C) && has_key(KeyCode::BTN_Z) && !has_key(KeyCode::BTN_SELECT);
        Layout { range, right, triggers, buttons: if in_order { &IN_ORDER } else { &BUTTONS } }
    }

    fn axis(&self, s: &mut PadState, axis: Abs, value: i32) {
        let Some(&(min, max)) = self.range.get(&axis.0) else { return };
        let at = (value - min) as f32 / (max - min).max(1) as f32;
        let stick = (at * 65535.0 - 32768.0).round() as i16;
        let trigger = (at * 255.0).round() as u8;
        if axis == Abs::ABS_X {
            s.lx = stick;
        } else if axis == Abs::ABS_Y {
            s.ly = stick;
        } else if axis == self.right.0 {
            s.rx = stick;
        } else if axis == self.right.1 {
            s.ry = stick;
        } else if self.triggers.is_some_and(|t| t.0 == axis) {
            s.lt = trigger;
        } else if self.triggers.is_some_and(|t| t.1 == axis) {
            s.rt = trigger;
        } else if axis == Abs::ABS_HAT0X {
            s.buttons = s.buttons & !(button::LEFT | button::RIGHT) | choose(value, button::LEFT, button::RIGHT);
        } else if axis == Abs::ABS_HAT0Y {
            s.buttons = s.buttons & !(button::UP | button::DOWN) | choose(value, button::UP, button::DOWN);
        }
    }

    fn key(&self, s: &mut PadState, key: KeyCode, down: bool) {
        // Los mandos sin gatillos analógicos los informan como botones.
        if let Some((bit, _)) = self.buttons.iter().find(|(_, k)| *k == key) {
            s.buttons = if down { s.buttons | bit } else { s.buttons & !bit };
        } else if self.triggers.is_none() && key == KeyCode::BTN_TL2 {
            s.lt = if down { 255 } else { 0 };
        } else if self.triggers.is_none() && key == KeyCode::BTN_TR2 {
            s.rt = if down { 255 } else { 0 };
        }
    }
}

fn choose(value: i32, minus: u16, plus: u16) -> u16 {
    match value.signum() {
        -1 => minus,
        1 => plus,
        _ => 0,
    }
}

const BUTTONS: [(u16, KeyCode); 17] = [
    (button::A, KeyCode::BTN_SOUTH),
    (button::B, KeyCode::BTN_EAST),
    // Igual que en el mando virtual: los de Xbox informan X como "norte" e Y como "oeste".
    (button::X, KeyCode::BTN_NORTH),
    (button::Y, KeyCode::BTN_WEST),
    (button::LB, KeyCode::BTN_TL),
    (button::RB, KeyCode::BTN_TR),
    (button::BACK, KeyCode::BTN_SELECT),
    (button::BACK, KeyCode::KEY_BACK),
    (button::START, KeyCode::BTN_START),
    (button::GUIDE, KeyCode::BTN_MODE),
    (button::GUIDE, KeyCode::KEY_HOMEPAGE),
    (button::L3, KeyCode::BTN_THUMBL),
    (button::R3, KeyCode::BTN_THUMBR),
    (button::UP, KeyCode::BTN_DPAD_UP),
    (button::DOWN, KeyCode::BTN_DPAD_DOWN),
    (button::LEFT, KeyCode::BTN_DPAD_LEFT),
    (button::RIGHT, KeyCode::BTN_DPAD_RIGHT),
];

/// Los primeros Xbox One S por Bluetooth, y los 8BitDo que los imitan, numeran los botones de corrido:
/// los códigos no corresponden a su nombre.
const IN_ORDER: [(u16, KeyCode); 12] = [
    (button::A, KeyCode::BTN_SOUTH),
    (button::B, KeyCode::BTN_EAST),
    (button::X, KeyCode::BTN_C),
    (button::Y, KeyCode::BTN_NORTH),
    (button::LB, KeyCode::BTN_WEST),
    (button::RB, KeyCode::BTN_Z),
    (button::BACK, KeyCode::BTN_TL),
    (button::START, KeyCode::BTN_TR),
    (button::L3, KeyCode::BTN_TL2),
    (button::R3, KeyCode::BTN_TR2),
    (button::GUIDE, KeyCode::KEY_MENU),
    (button::GUIDE, KeyCode::BTN_MODE),
];

/// Un mando de este PC, desde que se enchufa hasta que se va. Devuelve su índice, que queda libre.
async fn run(device: Device, node: PathBuf, index: u8, shared: Shared, stopped: Arc<AtomicBool>) -> u8 {
    let name = device.name().unwrap_or("mando").trim().to_owned();
    if let Err(e) = follow(device, node, index, &shared, &stopped).await {
        eprintln!("mando de este PC «{name}»: {e}");
    }
    if !stopped.load(Ordering::Relaxed) {
        shared.pads.lock().unwrap().release(LOCAL, index, true);
    }
    index
}

async fn follow(mut device: Device, node: PathBuf, index: u8, shared: &Shared, stopped: &AtomicBool) -> std::io::Result<()> {
    // Primero se toma y después se entrega el virtual, para que el juego no reciba lo mismo dos veces.
    device.grab()?;
    let axes: Vec<_> = device.get_absinfo()?.collect();
    let layout = Layout::new(axes.iter().map(|(axis, info)| (axis.0, (info.minimum(), info.maximum()))).collect(), |key| {
        device.supported_keys().is_some_and(|keys| keys.contains(key))
    });
    let mut state = PadState::default();
    axes.iter().for_each(|(axis, info)| layout.axis(&mut state, *axis, info.value()));
    let able = device.supported_ff().is_some_and(|ff| ff.contains(FFEffectCode::FF_RUMBLE));
    {
        let mut pads = shared.pads.lock().unwrap();
        if stopped.load(Ordering::Relaxed) {
            return Ok(());
        }
        pads.claim(LOCAL, index, "", rumble(able.then_some(node))).map_err(std::io::Error::other)?;
    }
    let mut events = device.into_event_stream()?;
    // Termina con error cuando se desenchufa.
    while let Ok(event) = events.next_event().await {
        match event.destructure() {
            EventSummary::AbsoluteAxis(_, axis, value) => layout.axis(&mut state, axis, value),
            EventSummary::Key(_, key, value) => layout.key(&mut state, key, value != 0),
            EventSummary::Synchronization(_, SynchronizationCode::SYN_REPORT, _) => shared.pads.lock().unwrap().apply(LOCAL, index, state),
            _ => {}
        }
    }
    Ok(())
}

/// Lleva la vibración del juego al mando. Usa su propio hilo porque el driver puede tardar en responder.
fn rumble(node: Option<PathBuf>) -> RumbleOut {
    let (tx, rx) = std::sync::mpsc::channel::<Rumble>();
    if let Some(node) = node {
        std::thread::spawn(move || {
            // Se abre aparte: si compartiera el archivo, el mando seguiría tomado mientras viva este hilo.
            let Ok(mut device) = Device::open(node) else { return };
            let mut effect: Option<FFEffect> = None;
            while let Ok(r) = rx.recv() {
                if r.ms == 0 {
                    let _ = effect.as_mut().map(FFEffect::stop);
                    continue;
                }
                let data = FFEffectData {
                    direction: 0,
                    trigger: FFTrigger::default(),
                    replay: FFReplay { length: r.ms, delay: 0 },
                    kind: FFEffectKind::Rumble { strong_magnitude: r.strong, weak_magnitude: r.weak },
                };
                // Un solo efecto que se va cambiando: los mandos tienen pocos espacios.
                if effect.as_mut().is_none_or(|e| e.update(data).is_err()) {
                    effect = device.upload_ff_effect(data).ok();
                }
                let _ = effect.as_mut().map(|e| e.play(1));
            }
        });
    }
    let tx = std::sync::Mutex::new(tx);
    Arc::new(move |r| {
        let _ = tx.lock().unwrap().send(r);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cada_tipo_de_mando_queda_igual() {
        let range = |axes: &[(Abs, i32, i32)]| Layout::new(axes.iter().map(|(a, min, max)| (a.0, (*min, *max))).collect(), |_| false);
        let stick = (-32768, 32767);
        // Xbox por cable (xpad).
        let usb = range(&[(Abs::ABS_X, stick.0, stick.1), (Abs::ABS_RX, stick.0, stick.1), (Abs::ABS_RY, stick.0, stick.1), (Abs::ABS_Z, 0, 1023), (Abs::ABS_RZ, 0, 1023), (Abs::ABS_HAT0X, -1, 1)]);
        let mut s = PadState::default();
        for (axis, value) in [(Abs::ABS_X, -32768), (Abs::ABS_RY, 32767), (Abs::ABS_Z, 1023), (Abs::ABS_RZ, 0), (Abs::ABS_HAT0X, 1)] {
            usb.axis(&mut s, axis, value);
        }
        usb.key(&mut s, KeyCode::BTN_NORTH, true);
        usb.key(&mut s, KeyCode::BTN_TL2, true);
        assert_eq!(s, PadState { buttons: button::X | button::RIGHT, lt: 255, lx: -32768, ry: 32767, ..Default::default() });
        usb.axis(&mut s, Abs::ABS_HAT0X, -1);
        usb.key(&mut s, KeyCode::BTN_NORTH, false);
        assert_eq!(s.buttons, button::LEFT);

        // Xbox por Bluetooth: el centro de cada stick queda en cero.
        let bt = range(&[(Abs::ABS_X, 0, 65535), (Abs::ABS_Z, 0, 65535), (Abs::ABS_RZ, 0, 65535), (Abs::ABS_BRAKE, 0, 1023), (Abs::ABS_GAS, 0, 1023)]);
        let mut s = PadState::default();
        for (axis, value) in [(Abs::ABS_X, 32768), (Abs::ABS_Z, 65535), (Abs::ABS_GAS, 1023), (Abs::ABS_BRAKE, 0)] {
            bt.axis(&mut s, axis, value);
        }
        assert_eq!(s, PadState { rx: 32767, rt: 255, ..Default::default() });

        // 8BitDo Pro 2 por Bluetooth, tal como lo muestra el kernel.
        let keys: Vec<u16> = (304..=313).chain([139]).collect();
        let pro2 = Layout::new([(Abs::ABS_X, 0, 65535), (Abs::ABS_RX, 0, 65535), (Abs::ABS_Z, 0, 1023), (Abs::ABS_RZ, 0, 1023)].iter().map(|(a, min, max)| (a.0, (*min, *max))).collect(), |k| keys.contains(&k.0));
        let expected = [button::A, button::B, button::X, button::Y, button::LB, button::RB, button::BACK, button::START, button::L3, button::R3, button::GUIDE];
        for (key, bit) in keys.iter().zip(expected) {
            let mut s = PadState::default();
            pro2.key(&mut s, KeyCode(*key), true);
            assert_eq!(s, PadState { buttons: bit, ..Default::default() }, "tecla {key}");
        }

        // Genérico, con gatillos que solo se presionan.
        let plain = range(&[(Abs::ABS_X, 0, 255), (Abs::ABS_Z, 0, 255), (Abs::ABS_RZ, 0, 255)]);
        let mut s = PadState::default();
        plain.key(&mut s, KeyCode::BTN_TR2, true);
        plain.axis(&mut s, Abs::ABS_Z, 0);
        assert_eq!((s.rt, s.rx), (255, -32768));
    }
}
