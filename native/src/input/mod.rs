//! Entrada remota: convierte lo que envía cada amigo en mandos, teclado y mouse de este PC.
//!
//! Todo lo que llega por aquí viene de la red. Los permisos se comprueban en este módulo,
//! en el PC que comparte, y no en la app de quien se conecta.

mod guest;
mod keymap;
#[cfg(target_os = "linux")]
mod local;
mod pads;

#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod backend;
#[cfg(windows)]
#[path = "windows.rs"]
mod backend;

/// Por qué este PC no puede recibir mandos remotos, si es que no puede.
pub fn pad_problem() -> Option<String> {
    backend::check_pads().err()
}

pub use guest::{Guest, Shared};
#[cfg(target_os = "linux")]
pub use local::Local;
pub use pads::{HOLD, LOCAL, Pads, combo};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Cada cuánto se revisan la mesa y los mandos.
pub const TICK: Duration = Duration::from_millis(25);

/// Cuánto se sigue mostrando en uso después de soltar, para que un toque corto alcance a verse.
const GLOW: Duration = Duration::from_millis(250);

fn recent(at: Option<Instant>) -> bool {
    at.is_some_and(|at| at.elapsed() < GLOW)
}

/// Lo que alguien está usando en este momento y sí llega a este PC. Solo se muestra: no controla nada.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Active {
    pub gamepad: bool,
    pub keyboard: bool,
    pub mouse: bool,
}

/// Lo que debe saber la app de este PC: la pantalla de puestos y sus propios mandos.
#[derive(Default)]
pub struct Watch {
    seen: u64,
    table: bool,
    seats: Vec<u8>,
    active: Active,
}

/// Lo que cambió desde la vez anterior.
#[derive(Default)]
pub struct News {
    pub table: Option<Value>,
    pub seats: Option<Vec<u8>>,
    pub active: Option<Active>,
}

impl Watch {
    /// Avanza la mesa y devuelve lo nuevo.
    pub fn look(&mut self, shared: &Shared) -> News {
        let mut news = News::default();
        let mut pads = shared.pads.lock().unwrap();
        pads.tick(Instant::now());
        let active = Active { gamepad: pads.in_use(LOCAL), ..Default::default() };
        if active != std::mem::replace(&mut self.active, active) {
            news.active = Some(active);
        }
        if pads.version() == self.seen {
            return news;
        }
        self.seen = pads.version();
        let was = std::mem::replace(&mut self.table, pads.table_open());
        news.table = (was || self.table).then(|| pads.view(LOCAL));
        let seats: Vec<u8> = pads.seats_of(LOCAL).into_values().collect();
        if seats != self.seats {
            self.seats.clone_from(&seats);
            news.seats = Some(seats);
        }
        news
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Perms {
    pub audio: bool,
    pub gamepad: bool,
    pub keyboard: bool,
    pub mouse: bool,
}

/// Estado completo de un mando. Los ejes verticales son positivos hacia abajo (como en los navegadores).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PadState {
    pub buttons: u16,
    pub lt: u8,
    pub rt: u8,
    pub lx: i16,
    pub ly: i16,
    pub rx: i16,
    pub ry: i16,
}

/// Bits de `PadState::buttons`: el índice del mando estándar de la Gamepad API,
/// salvo el 6 (botón guía), que allí corresponde a un gatillo y aquí viaja aparte.
pub mod button {
    pub const A: u16 = 1 << 0;
    pub const B: u16 = 1 << 1;
    pub const X: u16 = 1 << 2;
    pub const Y: u16 = 1 << 3;
    pub const LB: u16 = 1 << 4;
    pub const RB: u16 = 1 << 5;
    pub const GUIDE: u16 = 1 << 6;
    pub const BACK: u16 = 1 << 8;
    pub const START: u16 = 1 << 9;
    pub const L3: u16 = 1 << 10;
    pub const R3: u16 = 1 << 11;
    pub const UP: u16 = 1 << 12;
    pub const DOWN: u16 = 1 << 13;
    pub const LEFT: u16 = 1 << 14;
    pub const RIGHT: u16 = 1 << 15;
}

pub const PAD_PACKET_LEN: usize = 16;

/// Paquete de mando: versión, índice, secuencia y estado completo, en little-endian.
/// Lleva siempre el estado entero, así que perder un paquete no deja botones pegados.
pub fn parse_pad(b: &[u8]) -> Option<(u8, u16, PadState)> {
    let b: &[u8; PAD_PACKET_LEN] = b.try_into().ok()?;
    if b[0] != 1 {
        return None;
    }
    let u = |i: usize| u16::from_le_bytes([b[i], b[i + 1]]);
    let state = PadState {
        buttons: u(4),
        lt: b[6],
        rt: b[7],
        lx: u(8) as i16,
        ly: u(10) as i16,
        rx: u(12) as i16,
        ry: u(14) as i16,
    };
    Some((b[1], u(2), state))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rumble {
    pub strong: u16,
    pub weak: u16,
    pub ms: u16,
}

type RumbleFn = Box<dyn Fn(Rumble) + Send>;

/// Destino de la vibración. Se puede cambiar mientras el mando sigue vivo, al reconectar.
#[derive(Clone, Default)]
pub struct RumbleSink(Arc<Mutex<Option<RumbleFn>>>);

impl RumbleSink {
    pub fn set(&self, f: Option<RumbleFn>) {
        *self.0.lock().unwrap() = f;
    }
    pub fn send(&self, rumble: Rumble) {
        if let Some(f) = &*self.0.lock().unwrap() {
            f(rumble);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paquete_de_mando() {
        let mut p = [0u8; PAD_PACKET_LEN];
        p[0] = 1;
        p[1] = 2;
        p[2..4].copy_from_slice(&513u16.to_le_bytes());
        p[4..6].copy_from_slice(&(button::A | button::RIGHT).to_le_bytes());
        p[7] = 255;
        p[10..12].copy_from_slice(&(-32768i16).to_le_bytes());
        let (index, seq, s) = parse_pad(&p).unwrap();
        assert_eq!((index, seq, s.buttons, s.rt, s.ly), (2, 513, 0x8001, 255, -32768));
        assert!(parse_pad(&p[..15]).is_none());
        p[0] = 9;
        assert!(parse_pad(&p).is_none());
    }
}
