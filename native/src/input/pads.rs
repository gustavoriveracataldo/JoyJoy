//! Reparto de mandos virtuales: a quién pertenece cada número de jugador.

use super::{PadState, RumbleSink, backend};
use std::time::{Duration, Instant};

/// Cuánto se guarda el puesto de alguien que se cayó, para que vuelva con el mismo número.
pub const HOLD: Duration = Duration::from_secs(60);
/// El jugador 1 es quien está frente al PC; los amigos ocupan del 2 al 8.
const SLOTS: std::ops::RangeInclusive<u8> = 2..=8;

struct Slot {
    number: u8,
    owner: String,
    index: u8,
    pad: backend::Pad,
    rumble: RumbleSink,
    released: Option<Instant>,
}

#[derive(Default)]
pub struct Pads {
    slots: Vec<Slot>,
}

impl Pads {
    /// Entrega un mando a `owner`. Si ya tenía uno guardado, recupera el mismo.
    pub fn claim(&mut self, owner: &str, index: u8) -> Result<(u8, RumbleSink), String> {
        self.purge(Instant::now());
        if let Some(slot) = self.find(owner, index) {
            slot.released = None;
            return Ok((slot.number, slot.rumble.clone()));
        }
        let free = SLOTS.clone().find(|n| self.slots.iter().all(|s| s.number != *n));
        let number = match free {
            Some(n) => n,
            None => {
                // Todo ocupado: se usa el puesto guardado hace más tiempo, si hay alguno.
                let (i, _) = self
                    .slots
                    .iter()
                    .enumerate()
                    .filter_map(|(i, s)| Some((i, s.released?)))
                    .min_by_key(|(_, at)| *at)
                    .ok_or("Ya no quedan puestos para más mandos.")?;
                self.slots.remove(i).number
            }
        };
        let rumble = RumbleSink::default();
        let pad = backend::Pad::open(number, rumble.clone())?;
        self.slots.push(Slot { number, owner: owner.into(), index, pad, rumble: rumble.clone(), released: None });
        Ok((number, rumble))
    }

    pub fn apply(&mut self, owner: &str, index: u8, state: PadState) {
        if let Some(slot) = self.find(owner, index) {
            slot.pad.apply(state);
        }
    }

    /// Suelta el mando. Con `hold` queda enchufado y en reposo, a la espera de que vuelva su dueño.
    pub fn release(&mut self, owner: &str, index: u8, hold: bool) {
        if let Some(slot) = self.find(owner, index) {
            slot.pad.apply(PadState::default());
            slot.rumble.set(None);
            slot.released = Some(Instant::now());
        }
        if !hold {
            self.slots.retain(|s| !(s.owner == owner && s.index == index));
        }
    }

    /// Desconecta los mandos cuya espera ya terminó.
    pub fn purge(&mut self, now: Instant) {
        self.slots.retain(|s| s.released.is_none_or(|at| now.saturating_duration_since(at) < HOLD));
    }

    fn find(&mut self, owner: &str, index: u8) -> Option<&mut Slot> {
        self.slots.iter_mut().find(|s| s.owner == owner && s.index == index)
    }
}
