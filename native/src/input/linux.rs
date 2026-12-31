//! Linux: dispositivos virtuales del kernel mediante uinput. Los juegos los ven como hardware real.

use super::{PadState, Rumble, RumbleSink, button, keymap};
use evdev::uinput::{VirtualDevice, VirtualEventStream};
use evdev::{
    AbsInfo, AbsoluteAxisCode as Abs, AttributeSet, BusType, EventSummary, EventType, FFEffectCode, FFEffectKind, InputEvent, InputId,
    KeyCode, RelativeAxisCode as Rel, UInputCode, UinputAbsSetup,
};
use std::collections::HashMap;
use tokio::sync::mpsc;

const PAD_BUTTONS: [(u16, KeyCode); 11] = [
    (button::A, KeyCode::BTN_SOUTH),
    (button::B, KeyCode::BTN_EAST),
    // El driver xpad informa X e Y con los códigos "norte" y "oeste"; los juegos esperan justo eso.
    (button::X, KeyCode::BTN_NORTH),
    (button::Y, KeyCode::BTN_WEST),
    (button::LB, KeyCode::BTN_TL),
    (button::RB, KeyCode::BTN_TR),
    (button::BACK, KeyCode::BTN_SELECT),
    (button::START, KeyCode::BTN_START),
    (button::GUIDE, KeyCode::BTN_MODE),
    (button::L3, KeyCode::BTN_THUMBL),
    (button::R3, KeyCode::BTN_THUMBR),
];

fn explain(e: std::io::Error) -> String {
    match e.kind() {
        // La app ofrece un botón que lo resuelve (ver `app/pads.js`).
        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::NotFound => "Falta un permiso del sistema para crear mandos virtuales.".into(),
        _ => format!("No se pudo crear el dispositivo virtual: {e}"),
    }
}

pub fn check_pads() -> Result<(), String> {
    std::fs::OpenOptions::new().write(true).open("/dev/uinput").map(drop).map_err(explain)
}

/// Mando de Xbox 360 virtual. Al soltarlo, el sistema lo ve desenchufarse.
pub struct Pad {
    tx: mpsc::UnboundedSender<PadState>,
}

impl Pad {
    pub fn open(number: u8, rumble: RumbleSink) -> Result<Self, String> {
        let device = build_pad(number).map_err(explain)?;
        let stream = device.into_event_stream().map_err(explain)?;
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(run_pad(stream, rx, rumble));
        Ok(Pad { tx })
    }

    pub fn apply(&mut self, state: PadState) {
        let _ = self.tx.send(state);
    }
}

fn build_pad(number: u8) -> std::io::Result<VirtualDevice> {
    let stick = AbsInfo::new(0, -32768, 32767, 16, 128, 0);
    let trigger = AbsInfo::new(0, 0, 255, 0, 0, 0);
    let hat = AbsInfo::new(0, -1, 1, 0, 0, 0);
    let keys: AttributeSet<KeyCode> = PAD_BUTTONS.iter().map(|(_, k)| *k).collect();
    // Las pruebas usan otro nombre para no confundirse con los mandos de una partida en curso.
    let name = std::env::var("JOYJOY_PAD_NAME").unwrap_or_else(|_| "JoyJoy X-Box 360 pad".into());
    let name = format!("{name} {number}");
    let mut builder = VirtualDevice::builder()?
        .name(&name)
        // Identidad de un mando Xbox 360 con cable: SDL, Steam, Proton y los emuladores ya lo conocen.
        .input_id(InputId::new(BusType::BUS_USB, 0x045e, 0x028e, 0x0110))
        .with_keys(&keys)?
        .with_ff(&AttributeSet::from_iter([FFEffectCode::FF_RUMBLE]))?
        .with_ff_effects_max(16);
    for (axis, info) in [
        (Abs::ABS_X, stick),
        (Abs::ABS_Y, stick),
        (Abs::ABS_RX, stick),
        (Abs::ABS_RY, stick),
        (Abs::ABS_Z, trigger),
        (Abs::ABS_RZ, trigger),
        (Abs::ABS_HAT0X, hat),
        (Abs::ABS_HAT0Y, hat),
    ] {
        builder = builder.with_absolute_axis(&UinputAbsSetup::new(axis, info))?;
    }
    builder.build()
}

/// Eventos necesarios para pasar de un estado a otro.
fn diff(old: &PadState, new: &PadState) -> Vec<InputEvent> {
    let mut events = Vec::new();
    for (bit, key) in PAD_BUTTONS {
        if (old.buttons ^ new.buttons) & bit != 0 {
            events.push(InputEvent::new(EventType::KEY.0, key.0, (new.buttons & bit != 0) as i32));
        }
    }
    let hat = |s: &PadState, minus, plus| (s.buttons & plus != 0) as i32 - (s.buttons & minus != 0) as i32;
    for (axis, a, b) in [
        (Abs::ABS_X, old.lx as i32, new.lx as i32),
        (Abs::ABS_Y, old.ly as i32, new.ly as i32),
        (Abs::ABS_RX, old.rx as i32, new.rx as i32),
        (Abs::ABS_RY, old.ry as i32, new.ry as i32),
        (Abs::ABS_Z, old.lt as i32, new.lt as i32),
        (Abs::ABS_RZ, old.rt as i32, new.rt as i32),
        (Abs::ABS_HAT0X, hat(old, button::LEFT, button::RIGHT), hat(new, button::LEFT, button::RIGHT)),
        (Abs::ABS_HAT0Y, hat(old, button::UP, button::DOWN), hat(new, button::UP, button::DOWN)),
    ] {
        if a != b {
            events.push(InputEvent::new(EventType::ABSOLUTE.0, axis.0, b));
        }
    }
    events
}

async fn run_pad(mut stream: VirtualEventStream, mut rx: mpsc::UnboundedReceiver<PadState>, rumble: RumbleSink) {
    let mut current = PadState::default();
    let mut effects: HashMap<u16, Rumble> = HashMap::new();
    loop {
        tokio::select! {
            state = rx.recv() => {
                let Some(state) = state else { return };
                let events = diff(&current, &state);
                current = state;
                if !events.is_empty() && stream.device_mut().emit(&events).is_err() {
                    return;
                }
            }
            event = stream.next_event() => {
                let Ok(event) = event else { return };
                match event.destructure() {
                    // El juego sube un efecto de vibración y queda bloqueado hasta que se le responde.
                    EventSummary::UInput(ev, UInputCode::UI_FF_UPLOAD, _) => {
                        if let Ok(mut upload) = stream.device_mut().process_ff_upload(ev) {
                            let data = upload.effect();
                            if let FFEffectKind::Rumble { strong_magnitude, weak_magnitude } = data.kind {
                                let ms = if data.replay.length == 0 { 5000 } else { data.replay.length };
                                effects.insert(upload.effect_id() as u16, Rumble { strong: strong_magnitude, weak: weak_magnitude, ms });
                            }
                            upload.set_retval(0);
                        }
                    }
                    EventSummary::UInput(ev, UInputCode::UI_FF_ERASE, _) => {
                        if let Ok(erase) = stream.device_mut().process_ff_erase(ev) {
                            effects.remove(&(erase.effect_id() as u16));
                        }
                    }
                    EventSummary::ForceFeedback(_, FFEffectCode(id), value) => {
                        if let Some(effect) = effects.get(&id) {
                            rumble.send(if value > 0 { *effect } else { Rumble { strong: 0, weak: 0, ms: 0 } });
                        }
                    }
                    _ => {}
                }
            }
        }
    }
}

/// Teclado y mouse virtuales.
pub struct Desk {
    keyboard: VirtualDevice,
    mouse: VirtualDevice,
}

const MOUSE_BUTTONS: [KeyCode; 5] = [KeyCode::BTN_LEFT, KeyCode::BTN_MIDDLE, KeyCode::BTN_RIGHT, KeyCode::BTN_SIDE, KeyCode::BTN_EXTRA];

impl Desk {
    pub fn open() -> Result<Self, String> {
        let build = || -> std::io::Result<Self> {
            let keys: AttributeSet<KeyCode> = keymap::KEYS.iter().map(|k| KeyCode(k.linux)).collect();
            let keyboard = VirtualDevice::builder()?.name("JoyJoy keyboard").with_keys(&keys)?.build()?;
            let mouse = VirtualDevice::builder()?
                .name("JoyJoy mouse")
                .with_keys(&AttributeSet::from_iter(MOUSE_BUTTONS))?
                .with_relative_axes(&AttributeSet::from_iter([Rel::REL_X, Rel::REL_Y, Rel::REL_WHEEL, Rel::REL_HWHEEL]))?
                .build()?;
            Ok(Desk { keyboard, mouse })
        };
        build().map_err(explain)
    }
    pub fn key(&mut self, key: &keymap::Key, down: bool) {
        let _ = self.keyboard.emit(&[InputEvent::new(EventType::KEY.0, key.linux, down as i32)]);
    }
    pub fn button(&mut self, b: u8, down: bool) {
        if let Some(code) = MOUSE_BUTTONS.get(b as usize) {
            let _ = self.mouse.emit(&[InputEvent::new(EventType::KEY.0, code.0, down as i32)]);
        }
    }
    fn relative(&mut self, pairs: [(Rel, i32); 2]) {
        let events: Vec<_> = pairs.iter().filter(|(_, v)| *v != 0).map(|(a, v)| InputEvent::new(EventType::RELATIVE.0, a.0, *v)).collect();
        if !events.is_empty() {
            let _ = self.mouse.emit(&events);
        }
    }
    pub fn motion(&mut self, dx: i32, dy: i32) {
        self.relative([(Rel::REL_X, dx), (Rel::REL_Y, dy)]);
    }
    pub fn wheel(&mut self, dx: i32, dy: i32) {
        self.relative([(Rel::REL_HWHEEL, dx), (Rel::REL_WHEEL, -dy)]);
    }
}
