//! La mesa: qué mando de verdad maneja cada mando virtual.
//!
//! Para el juego los mandos virtuales («puestos») no cambian. Cambiar de puesto es cambiar quién los maneja,
//! como pasarse los controles en persona. Mientras la mesa está abierta, el juego ve todos los mandos quietos.
//!
//! Si dos confirman el mismo puesto lo manejan entre los dos. También se puede elegir uno que nadie usa: así una sola
//! persona prueba un juego como jugador 1 y como 2. Un puesto que se deja queda enchufado y quieto para poder volver.

use super::{PadState, Rumble, RumbleSink, backend, button, recent};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Cuánto se guarda el puesto de alguien que se cayó, para que vuelva con el mismo número.
pub const HOLD: Duration = Duration::from_secs(60);
/// Dueño de los mandos enchufados en este PC.
pub const LOCAL: &str = "este-pc";
const LAST_SEAT: u8 = 8;
/// Cuánto hay que mantener la combinación, para que no salte jugando.
const COMBO_HOLD: Duration = Duration::from_millis(500);
/// Al terminar, la mesa muestra un instante cómo quedaron los puestos.
const SHOW_RESULT: Duration = Duration::from_millis(900);
/// Si nadie toca nada, la mesa se cierra sola y el juego sigue.
const ABANDONED: Duration = Duration::from_secs(45);

/// Bits de la combinación: los de `button`, más los dos gatillos.
pub mod combo {
    use super::button;
    pub const LT: u32 = 1 << 16;
    pub const RT: u32 = 1 << 17;
    pub const DEFAULT: u32 = (button::LB | button::RB | button::BACK) as u32;
}

pub type RumbleOut = Arc<dyn Fn(Rumble) + Send + Sync>;

pub trait Device: Send {
    fn apply(&mut self, state: PadState);
}
impl Device for backend::Pad {
    fn apply(&mut self, state: PadState) {
        backend::Pad::apply(self, state);
    }
}
type Open = fn(u8, RumbleSink) -> Result<Box<dyn Device>, String>;

struct Seat {
    device: Box<dyn Device>,
    rumble: RumbleSink,
}

/// Un mando de verdad, de un amigo o de este PC. Siempre maneja exactamente un puesto, solo o con otros.
struct Player {
    /// Identifica al mando en la pantalla de puestos sin revelar la cuenta de su dueño.
    id: u32,
    owner: String,
    index: u8,
    name: String,
    out: RumbleOut,
    seat: u8,
    raw: PadState,
    used: Option<Instant>,
    gone: Option<Instant>,
    /// Al cerrar la mesa se espera a que suelte los botones: el que confirmó no debe llegar al juego.
    muted: bool,
    combo_since: Option<Instant>,
    combo_used: bool,
    // En la mesa:
    at: u8,
    ready: bool,
    side: i8,
}

struct Table {
    by: String,
    touched: Instant,
    done: Option<Instant>,
}

pub struct Pads {
    open: Open,
    seats: BTreeMap<u8, Seat>,
    players: Vec<Player>,
    table: Option<Table>,
    combo: u32,
    next_id: u32,
    version: u64,
    /// Aviso para quien está en este PC, por ejemplo si su mando no puede cambiar de puesto.
    note: Option<String>,
    /// Cómo se llama quien está en este PC.
    host: String,
}

impl Default for Pads {
    fn default() -> Self {
        Pads::new(|number, rumble| Ok(Box::new(backend::Pad::open(number, rumble)?)))
    }
}

fn at_rest(s: &PadState) -> bool {
    s.buttons == 0 && s.lt < 40 && s.rt < 40
}

/// Un stick gastado no vuelve justo al centro: solo cuenta si se mueve en serio.
fn touched(s: &PadState) -> bool {
    !at_rest(s) || [s.lx, s.ly, s.rx, s.ry].iter().any(|v| v.unsigned_abs() > 8_000)
}

/// Hacia dónde apunta la cruceta o el stick izquierdo. Al volver al centro exige bajar más, para no rebotar.
fn side(s: &PadState, before: i8) -> i8 {
    let pressed = |bit| (s.buttons & bit != 0) as i8;
    let cross = pressed(button::RIGHT) - pressed(button::LEFT);
    let limit = if before == 0 { 18_000 } else { 9_000 };
    match s.lx {
        _ if cross != 0 => cross,
        x if x > limit => 1,
        x if x < -limit => -1,
        _ => 0,
    }
}

/// Lo que ve el juego cuando dos manejan el mismo puesto: los botones de ambos y, en cada stick y gatillo, a quien más lo mueve.
fn merge(a: PadState, b: PadState) -> PadState {
    let mut buttons = a.buttons | b.buttons;
    // Un mando de verdad no puede apuntar a dos lados opuestos: se anulan.
    for both in [button::LEFT | button::RIGHT, button::UP | button::DOWN] {
        if buttons & both == both {
            buttons &= !both;
        }
    }
    let far = |(x, y): (i16, i16)| (x as i64).pow(2) + (y as i64).pow(2);
    let stick = |a, b| if far(b) > far(a) { b } else { a };
    let ((lx, ly), (rx, ry)) = (stick((a.lx, a.ly), (b.lx, b.ly)), stick((a.rx, a.ry), (b.rx, b.ry)));
    PadState { buttons, lt: a.lt.max(b.lt), rt: a.rt.max(b.rt), lx, ly, rx, ry }
}

fn pressed(s: &PadState) -> u32 {
    s.buttons as u32 | if s.lt > 100 { combo::LT } else { 0 } | if s.rt > 100 { combo::RT } else { 0 }
}

impl Pads {
    fn new(open: Open) -> Self {
        Pads { open, seats: BTreeMap::new(), players: vec![], table: None, combo: combo::DEFAULT, next_id: 0, version: 0, note: None, host: String::new() }
    }

    /// Cambia cada vez que hay algo nuevo que mostrar o avisar.
    pub fn version(&self) -> u64 {
        self.version
    }
    pub fn set_combo(&mut self, combo: u32) {
        self.combo = combo;
        self.version += 1;
    }
    pub fn set_host(&mut self, name: String) {
        self.host = name;
    }
    pub fn set_note(&mut self, note: Option<String>) {
        if self.note != note {
            self.note = note;
            self.version += 1;
        }
    }

    /// Entrega un puesto a un mando. Si ya tenía uno guardado, recupera el mismo.
    pub fn claim(&mut self, owner: &str, index: u8, name: &str, out: RumbleOut) -> Result<u8, String> {
        self.purge(Instant::now());
        if let Some(p) = self.find(owner, index) {
            (p.gone, p.name, p.out, p.muted) = (None, name.into(), out, true);
            let seat = p.seat;
            self.changed();
            return Ok(seat);
        }
        let first = self.first(owner);
        let number = loop {
            if let Some(n) = (first..=LAST_SEAT).find(|n| !self.used(*n)) {
                break n;
            }
            // Todo ocupado: se usa el puesto guardado hace más tiempo, si hay alguno.
            let held = self.players.iter().enumerate().filter(|(_, p)| p.seat >= first).filter_map(|(i, p)| Some((p.gone?, i)));
            let (_, i) = held.min().ok_or("Ya no quedan puestos para más mandos.")?;
            self.remove(i);
        };
        self.plug(number)?;
        self.next_id += 1;
        self.players.push(Player {
            id: self.next_id,
            owner: owner.into(),
            index,
            name: name.into(),
            out,
            seat: number,
            raw: PadState::default(),
            used: None,
            gone: None,
            muted: false,
            combo_since: None,
            combo_used: false,
            at: number,
            ready: false,
            side: 0,
        });
        self.changed();
        Ok(number)
    }

    /// Suelta el mando. Con `hold` su puesto queda enchufado y en reposo, a la espera de que vuelva.
    pub fn release(&mut self, owner: &str, index: u8, hold: bool) {
        let Some(i) = self.players.iter().position(|p| p.owner == owner && p.index == index) else { return };
        let p = &mut self.players[i];
        (p.raw, p.gone, p.at, p.ready, p.side, p.combo_since) = (PadState::default(), Some(Instant::now()), p.seat, false, 0, None);
        let seat = p.seat;
        if !hold {
            self.remove(i);
        }
        if self.table.is_none() {
            self.drive(seat);
        }
        self.changed();
        self.settle();
    }
    pub fn release_all(&mut self, owner: &str) {
        for index in self.seats_of(owner).into_keys() {
            self.release(owner, index, false);
        }
    }

    /// Desconecta los mandos cuya espera ya terminó.
    pub fn purge(&mut self, now: Instant) {
        let over = |p: &Player| p.gone.is_some_and(|at| now.saturating_duration_since(at) >= HOLD);
        while let Some(i) = self.players.iter().position(over) {
            self.remove(i);
            self.changed();
        }
    }

    /// Puestos de los mandos conectados de alguien: índice del mando y número de jugador.
    pub fn seats_of(&self, owner: &str) -> BTreeMap<u8, u8> {
        self.players.iter().filter(|p| p.owner == owner && p.gone.is_none()).map(|p| (p.index, p.seat)).collect()
    }

    /// Si alguien está presionando o moviendo algo en alguno de sus mandos.
    pub fn in_use(&self, owner: &str) -> bool {
        self.players.iter().any(|p| p.owner == owner && p.gone.is_none() && (touched(&p.raw) || recent(p.used)))
    }

    /// Estado nuevo de un mando: va al juego o, si la mesa está abierta, mueve su ficha.
    pub fn apply(&mut self, owner: &str, index: u8, state: PadState) {
        let Some(i) = self.players.iter().position(|p| p.owner == owner && p.index == index) else { return };
        let before = std::mem::replace(&mut self.players[i].raw, state);
        if touched(&state) {
            self.players[i].used = Some(Instant::now());
        }
        if self.check_combo(i, Instant::now()) {
            return;
        }
        match &self.table {
            Some(t) if t.done.is_none() => self.navigate(i, before, state),
            Some(_) => {}
            None => {
                let p = &mut self.players[i];
                p.muted &= !at_rest(&state);
                if !p.muted {
                    let seat = p.seat;
                    self.drive(seat);
                }
            }
        }
    }

    /// Llamar varias decenas de veces por segundo.
    pub fn tick(&mut self, now: Instant) {
        self.purge(now);
        for i in 0..self.players.len() {
            self.check_combo(i, now);
        }
        let Some(table) = &self.table else { return };
        match table.done {
            Some(at) if now.saturating_duration_since(at) >= SHOW_RESULT => self.resume(),
            None if now.saturating_duration_since(table.touched) >= ABANDONED => self.finish(),
            _ => {}
        }
    }

    pub fn table_open(&self) -> bool {
        self.table.is_some()
    }
    /// Abre o cierra la mesa. Sin `open`, hace lo contrario de lo que hay.
    pub fn set_table(&mut self, by: &str, open: Option<bool>) {
        let now = self.table.is_some();
        match open.unwrap_or(!now) {
            true if !now => self.begin(by),
            false if now => self.finish(),
            _ => {}
        }
    }

    /// Lo que se muestra en la pantalla de puestos. Es igual para todos, salvo el aviso para quien está en este PC.
    pub fn view(&self, owner: &str) -> Value {
        let Some(table) = &self.table else { return json!({"t": "table", "open": false}) };
        let players: Vec<_> = self
            .players
            .iter()
            .map(|p| {
                json!({
                    "id": p.id, "name": if p.owner == LOCAL { &self.host } else { &p.name }, "pad": p.index, "seat": p.seat, "at": p.at,
                    "ready": p.ready, "away": p.gone.is_some(),
                })
            })
            .collect();
        json!({
            "t": "table", "open": true, "done": table.done.is_some(), "by": if table.by.is_empty() { &self.host } else { &table.by }, "combo": self.combo,
            "seats": self.offered(), "players": players,
            "note": self.note.as_ref().filter(|_| owner == LOCAL),
        })
    }

    fn find(&mut self, owner: &str, index: u8) -> Option<&mut Player> {
        self.players.iter_mut().find(|p| p.owner == owner && p.index == index)
    }
    /// Le pasa al juego lo que hacen todos los que manejan ese puesto.
    fn drive(&mut self, seat: u8) {
        let state = self.players.iter().filter(|p| p.seat == seat && !p.muted).map(|p| p.raw).fold(PadState::default(), merge);
        if let Some(seat) = self.seats.get_mut(&seat) {
            seat.device.apply(state);
        }
    }
    fn used(&self, seat: u8) -> bool {
        self.players.iter().any(|p| p.seat == seat)
    }
    /// El 1 es de quien está frente al PC, juegue con mando o con teclado.
    fn first(&self, owner: &str) -> u8 {
        if owner == LOCAL || self.players.iter().any(|p| p.owner == LOCAL) { 1 } else { 2 }
    }
    /// Los puestos que se pueden elegir: los enchufados y, aunque nadie los use, al menos dos y uno por mando.
    fn offered(&self) -> Vec<u8> {
        let first = self.first("");
        let last = (first + self.players.len().max(2) as u8 - 1).min(LAST_SEAT);
        (1..=LAST_SEAT).filter(|n| self.seats.contains_key(n) || (first..=last).contains(n)).collect()
    }
    /// Enchufa un puesto, si no lo estaba.
    fn plug(&mut self, number: u8) -> Result<(), String> {
        if !self.seats.contains_key(&number) {
            let rumble = RumbleSink::default();
            let device = (self.open)(number, rumble.clone())?;
            self.seats.insert(number, Seat { device, rumble });
        }
        Ok(())
    }
    /// Quita un mando y desenchufa los puestos que ya no usa nadie, salvo los anteriores a uno en uso:
    /// si se va el jugador 1, el 2 puede tomar su lugar.
    fn remove(&mut self, i: usize) {
        self.players.remove(i);
        let last = self.players.iter().map(|p| p.seat).max().unwrap_or(0);
        self.seats.retain(|n, _| *n <= last);
        let offered = self.offered();
        self.players.iter_mut().filter(|p| !offered.contains(&p.at)).for_each(|p| (p.at, p.ready) = (p.seat, false));
    }
    /// Conecta la vibración de cada puesto con quienes lo manejan ahora.
    fn changed(&mut self) {
        self.version += 1;
        for (number, seat) in &self.seats {
            let players = self.players.iter().filter(|p| p.seat == *number && p.gone.is_none() && self.table.is_none());
            let outs: Vec<RumbleOut> = players.map(|p| p.out.clone()).collect();
            seat.rumble.set((!outs.is_empty()).then(|| Box::new(move |r: Rumble| outs.iter().for_each(|out| out(r))) as _));
        }
    }

    /// Devuelve `true` si la combinación acaba de abrir o cerrar la mesa.
    fn check_combo(&mut self, i: usize, now: Instant) -> bool {
        let p = &mut self.players[i];
        if self.combo == 0 || pressed(&p.raw) & self.combo != self.combo {
            (p.combo_since, p.combo_used) = (None, false);
            return false;
        }
        let since = *p.combo_since.get_or_insert(now);
        if p.combo_used || now.saturating_duration_since(since) < COMBO_HOLD {
            return false;
        }
        p.combo_used = true;
        let name = p.name.clone();
        self.set_table(&name, None);
        true
    }

    fn begin(&mut self, by: &str) {
        if self.players.iter().all(|p| p.gone.is_some()) {
            return;
        }
        for p in &mut self.players {
            (p.at, p.ready, p.side) = (p.seat, false, side(&p.raw, 0));
            (p.out)(Rumble { strong: 0, weak: 0, ms: 0 });
        }
        self.seats.values_mut().for_each(|s| s.device.apply(PadState::default()));
        self.table = Some(Table { by: by.into(), touched: Instant::now(), done: None });
        self.changed();
    }

    fn navigate(&mut self, i: usize, before: PadState, now: PadState) {
        let seats = self.offered();
        let p = &self.players[i];
        let turned = side(&now, p.side);
        let step = if turned != p.side && !p.ready { turned } else { 0 };
        let next = match step {
            1 => seats.iter().find(|n| **n > p.at),
            -1 => seats.iter().rev().find(|n| **n < p.at),
            _ => None,
        };
        let at = next.copied().unwrap_or(p.at);
        let hit = |bit| now.buttons & !before.buttons & bit != 0;
        let p = &mut self.players[i];
        let was = (p.at, p.ready);
        (p.side, p.at) = (turned, at);
        if hit(button::A) {
            p.ready = true;
        } else if hit(button::B) {
            if p.ready { p.ready = false } else { p.at = p.seat }
        }
        if (p.at, p.ready) == was {
            return;
        }
        let confirmed = p.ready && !was.1;
        self.version += 1;
        if let Some(table) = &mut self.table {
            table.touched = Instant::now();
        }
        if confirmed {
            self.settle();
        }
    }

    /// Termina cuando todos confirmaron. Al último no se le asigna el que queda: puede querer compartir uno.
    fn settle(&mut self) {
        if self.table.as_ref().is_none_or(|t| t.done.is_some()) {
            return;
        }
        if self.players.iter().all(|p| p.gone.is_some() || p.ready) {
            self.finish();
        }
    }

    /// Reparte los puestos. Manda quien confirmó; después, quien no se movió de su sitio.
    /// Solo comparten quienes confirmaron el mismo, o los que ya compartían y siguen ahí.
    fn finish(&mut self) {
        if self.table.as_ref().is_none_or(|t| t.done.is_some()) {
            return;
        }
        let mut result: Vec<Option<u8>> = self.players.iter().map(|p| p.ready.then_some(p.at)).collect();
        let rules: [fn(&Player) -> Option<u8>; 3] = [|p| (p.at == p.seat).then_some(p.seat), |p| Some(p.at), |p| Some(p.seat)];
        for wish in rules {
            for i in 0..result.len() {
                let Some(n) = wish(&self.players[i]).filter(|_| result[i].is_none()) else { continue };
                let mut there = self.players.iter().zip(&result).filter(|(_, seat)| **seat == Some(n)).peekable();
                if there.peek().is_none() || (n == self.players[i].seat && there.any(|(o, _)| o.seat == n)) {
                    result[i] = Some(n);
                }
            }
        }
        let mut free = self.offered().into_iter().filter(|n| !result.contains(&Some(*n))).collect::<Vec<_>>().into_iter();
        for (i, seat) in result.into_iter().enumerate() {
            let seat = seat.or_else(|| free.next()).filter(|n| self.plug(*n).is_ok());
            let p = &mut self.players[i];
            p.seat = seat.unwrap_or(p.seat);
            (p.at, p.ready) = (p.seat, p.gone.is_none());
        }
        if let Some(table) = &mut self.table {
            table.done = Some(Instant::now());
        }
        self.changed();
    }

    /// Cierra la pantalla y devuelve los mandos al juego.
    fn resume(&mut self) {
        self.table = None;
        for p in &mut self.players {
            (p.ready, p.muted) = (false, !at_rest(&p.raw));
        }
        for seat in self.seats.keys().copied().collect::<Vec<_>>() {
            self.drive(seat);
        }
        self.changed();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::sync::Mutex;

    thread_local!(static GAME: RefCell<BTreeMap<u8, PadState>> = const { RefCell::new(BTreeMap::new()) });
    struct Fake(u8);
    impl Device for Fake {
        fn apply(&mut self, state: PadState) {
            GAME.with_borrow_mut(|g| g.insert(self.0, state));
        }
    }
    /// Botones que ve el juego en un puesto.
    fn game(seat: u8) -> u16 {
        GAME.with_borrow(|g| g.get(&seat).map_or(0, |s| s.buttons))
    }

    fn table(owners: &[&str]) -> Pads {
        let mut pads = Pads::new(|n, _| Ok(Box::new(Fake(n))));
        for o in owners {
            pads.claim(o, 0, o, Arc::new(|_| {})).unwrap();
        }
        pads
    }
    fn hold(p: &mut Pads, who: &str, buttons: u16) {
        p.apply(who, 0, PadState { buttons, ..Default::default() });
    }
    fn tap(p: &mut Pads, who: &str, buttons: u16) {
        hold(p, who, buttons);
        hold(p, who, 0);
    }
    fn seat(p: &Pads, who: &str) -> u8 {
        p.seats_of(who)[&0]
    }
    fn later(ms: u64) -> Instant {
        Instant::now() + Duration::from_millis(ms)
    }

    #[test]
    fn dos_se_cambian_los_controles() {
        let mut p = table(&[LOCAL, "derek"]);
        assert_eq!((seat(&p, LOCAL), seat(&p, "derek")), (1, 2));
        hold(&mut p, LOCAL, button::X);
        assert_eq!(game(1), button::X);

        // La combinación hay que mantenerla; al abrir, el juego ve los mandos quietos.
        let combo = combo::DEFAULT as u16;
        hold(&mut p, "derek", combo);
        assert!(!p.table_open());
        p.tick(later(600));
        assert!(p.table_open());
        assert_eq!((game(1), game(2)), (0, 0));
        p.tick(later(1200));
        assert!(p.table_open(), "mantenerla no la vuelve a cerrar");
        hold(&mut p, "derek", 0);

        // Derek va al 1 y confirma; la otra persona, al 2.
        tap(&mut p, "derek", button::LEFT);
        assert_eq!((game(1), game(2)), (0, 0));
        hold(&mut p, "derek", button::A);
        assert_eq!(p.view(LOCAL)["done"], false, "falta que elija la otra persona");
        tap(&mut p, LOCAL, button::RIGHT);
        tap(&mut p, LOCAL, button::A);
        assert_eq!((seat(&p, LOCAL), seat(&p, "derek")), (2, 1));
        assert_eq!(p.view(LOCAL)["done"], true);

        // El botón con que confirmó no llega al juego hasta que lo suelta.
        p.tick(later(1000));
        assert!(!p.table_open());
        hold(&mut p, "derek", button::A);
        assert_eq!(game(1), 0);
        tap(&mut p, "derek", 0);
        hold(&mut p, "derek", button::A);
        hold(&mut p, LOCAL, 0);
        hold(&mut p, LOCAL, button::Y);
        assert_eq!((game(1), game(2)), (button::A, button::Y));
    }

    #[test]
    fn con_tres_manda_quien_confirma() {
        let mut p = table(&[LOCAL, "ana", "beto"]);
        p.set_table("ana", Some(true));
        tap(&mut p, "ana", button::LEFT);
        tap(&mut p, "ana", button::A);
        assert_eq!(p.view(LOCAL)["done"], false);
        // B deshace; el stick también mueve, un puesto por empujón.
        tap(&mut p, "ana", button::B);
        tap(&mut p, "ana", button::A);
        for lx in [30_000, 31_000, 12_000, 30_000, 0, 30_000] {
            p.apply(LOCAL, 0, PadState { lx, ..Default::default() });
        }
        assert_eq!(p.view(LOCAL)["players"][0]["at"], 3);
        tap(&mut p, LOCAL, button::A);
        // Quien no decide no traba a los demás: al cerrar le queda el puesto libre.
        p.set_table("", Some(false));
        assert_eq!([LOCAL, "ana", "beto"].map(|w| seat(&p, w)), [3, 1, 2]);
    }

    /// Todos eligen el puesto 1 y vuelven al juego.
    fn all_to_one(p: &mut Pads, who: &[&str]) {
        p.set_table("", Some(true));
        for w in who {
            (1..seat(p, w)).for_each(|_| tap(p, w, button::LEFT));
            tap(p, w, button::A);
        }
        assert_eq!(p.view(LOCAL)["done"], true);
        p.tick(later(1000));
        assert!(!p.table_open());
    }

    #[test]
    fn dos_manejan_el_mismo_puesto() {
        let mut p = table(&[LOCAL, "derek"]);
        all_to_one(&mut p, &[LOCAL, "derek"]);
        assert_eq!((seat(&p, LOCAL), seat(&p, "derek")), (1, 1));

        // El juego ve los botones de ambos en el 1. Que uno suelte no suelta lo del otro.
        hold(&mut p, LOCAL, button::X);
        hold(&mut p, "derek", button::X | button::LB);
        assert_eq!((game(1), game(2)), (button::X | button::LB, 0));
        hold(&mut p, LOCAL, 0);
        assert_eq!(game(1), button::X | button::LB);
        hold(&mut p, "derek", button::LEFT);
        hold(&mut p, LOCAL, button::RIGHT | button::A);
        assert_eq!(game(1), button::A, "dos lados opuestos se anulan");

        // En el stick manda quien más lo mueve: el temblor del otro no molesta.
        p.apply(LOCAL, 0, PadState { lx: 900, ly: -700, lt: 20, ..Default::default() });
        p.apply("derek", 0, PadState { lx: -30_000, rt: 255, ..Default::default() });
        let seen = GAME.with_borrow(|g| g[&1]);
        assert_eq!((seen.lx, seen.ly, seen.lt, seen.rt), (-30_000, 0, 20, 255));

        // Si uno se cae, lo suyo se suelta, el otro sigue y al volver comparten de nuevo.
        hold(&mut p, LOCAL, button::Y);
        hold(&mut p, "derek", button::B);
        p.release("derek", 0, true);
        assert_eq!(game(1), button::Y);
        assert_eq!(p.claim("derek", 0, "derek", Arc::new(|_| {})), Ok(1));

        // Abrir y cerrar sin elegir los deja igual.
        p.set_table("", Some(true));
        assert_eq!(game(1), 0);
        p.set_table("", Some(false));
        assert_eq!((seat(&p, LOCAL), seat(&p, "derek")), (1, 1));
        p.tick(later(1000));

        // Y se separan eligiendo cada uno el suyo.
        p.set_table("", Some(true));
        hold(&mut p, LOCAL, 0);
        tap(&mut p, LOCAL, button::A);
        tap(&mut p, "derek", button::RIGHT);
        tap(&mut p, "derek", button::A);
        assert_eq!((seat(&p, LOCAL), seat(&p, "derek")), (1, 2));
    }

    fn plugged(p: &Pads) -> Vec<u8> {
        p.seats.keys().copied().collect()
    }
    /// Alguien abre la pantalla, se mueve una vez hacia un lado, confirma y vuelve al juego.
    fn go(p: &mut Pads, who: &str, side: u16) {
        p.set_table(who, Some(true));
        tap(p, who, side);
        tap(p, who, button::A);
        p.set_table(who, Some(false));
        p.tick(later(1000));
        assert!(!p.table_open());
    }

    #[test]
    fn al_irse_el_1_se_puede_volver_a_su_puesto() {
        let mut p = table(&[LOCAL, "derek"]);
        go(&mut p, "derek", button::LEFT);
        assert_eq!((seat(&p, LOCAL), seat(&p, "derek")), (2, 1));
        // Derek se desconecta y no vuelve. Su mando sigue ahí, quieto, para que el juego no pierda al jugador 1.
        p.release("derek", 0, true);
        p.purge(Instant::now() + HOLD);
        assert_eq!((seat(&p, LOCAL), plugged(&p)), (2, vec![1, 2]));
        go(&mut p, LOCAL, button::LEFT);
        hold(&mut p, LOCAL, button::X);
        assert_eq!((seat(&p, LOCAL), game(1), game(2)), (1, button::X, 0));
        // Quien llega ocupa el puesto que quedó libre, sin enchufar otro.
        p.claim("ana", 0, "ana", Arc::new(|_| {})).unwrap();
        assert_eq!((seat(&p, "ana"), plugged(&p)), (2, vec![1, 2]));
        // Lo mismo si a quien se va lo sacan.
        go(&mut p, "ana", button::LEFT);
        p.release_all("ana");
        assert_eq!((seat(&p, LOCAL), plugged(&p)), (2, vec![1, 2]));
        p.release_all(LOCAL);
        assert!(plugged(&p).is_empty(), "al dejar de compartir no queda ninguno");
    }

    #[test]
    fn nadie_queda_atrapado_en_el_3() {
        let mut p = table(&["ana", "beto", LOCAL]);
        assert_eq!((seat(&p, "ana"), seat(&p, "beto"), seat(&p, LOCAL)), (2, 3, 1));
        p.set_table("", Some(true));
        for (who, side, times) in [(LOCAL, button::RIGHT, 2), ("ana", button::LEFT, 1), ("beto", button::LEFT, 1)] {
            (0..times).for_each(|_| tap(&mut p, who, side));
            tap(&mut p, who, button::A);
        }
        p.tick(later(1000));
        assert_eq!((seat(&p, "ana"), seat(&p, "beto"), seat(&p, LOCAL)), (1, 2, 3));
        // Uno se cae y no vuelve, al otro lo sacan.
        p.release("ana", 0, true);
        p.purge(Instant::now() + HOLD);
        p.release_all("beto");
        assert_eq!((seat(&p, LOCAL), plugged(&p)), (3, vec![1, 2, 3]));
        for at in [2, 1] {
            go(&mut p, LOCAL, button::LEFT);
            hold(&mut p, LOCAL, button::X);
            assert_eq!((seat(&p, LOCAL), game(at)), (at, button::X));
            hold(&mut p, LOCAL, 0);
        }
    }

    #[test]
    fn una_persona_sola_prueba_como_1_y_como_2() {
        let mut p = table(&[LOCAL]);
        assert_eq!(plugged(&p), [1], "el 2 no existe hasta que alguien lo elige");
        p.set_table("", Some(true));
        assert_eq!(p.view(LOCAL)["seats"], json!([1, 2]));
        p.set_table("", Some(false));
        p.tick(later(1000));
        assert_eq!(plugged(&p), [1], "mirar no enchufa nada");
        for (side, at, other) in [(button::RIGHT, 2, 1), (button::LEFT, 1, 2), (button::RIGHT, 2, 1)] {
            go(&mut p, LOCAL, side);
            hold(&mut p, LOCAL, button::Y);
            assert_eq!((seat(&p, LOCAL), game(at), game(other)), (at, button::Y, 0));
            hold(&mut p, LOCAL, 0);
            assert_eq!(plugged(&p), [1, 2], "el juego ve siempre a los dos");
        }
    }

    #[test]
    fn irse_de_un_puesto_compartido_no_se_lo_quita_al_otro() {
        let mut p = table(&[LOCAL, "ana", "beto"]);
        all_to_one(&mut p, &[LOCAL, "ana", "beto"]);
        hold(&mut p, LOCAL, button::X);
        p.release("ana", 0, false);
        assert_eq!((seat(&p, LOCAL), seat(&p, "beto"), game(1)), (1, 1, button::X));
        assert_eq!(plugged(&p), [1], "se desenchufan los que sobraban");
        p.release("beto", 0, true);
        p.purge(Instant::now() + HOLD);
        assert_eq!(plugged(&p), [1]);
        assert_eq!(p.claim("ana", 0, "ana", Arc::new(|_| {})), Ok(2));

        // Quien confirma en el puesto de otro que no eligió se lo queda: compartir es cosa de dos.
        p.set_table("", Some(true));
        hold(&mut p, LOCAL, 0);
        tap(&mut p, "ana", button::LEFT);
        tap(&mut p, "ana", button::A);
        p.set_table("", Some(false));
        assert_eq!((seat(&p, LOCAL), seat(&p, "ana")), (2, 1));
    }

    #[test]
    fn cerrar_sin_confirmar_no_le_quita_el_puesto_a_nadie() {
        let mut p = table(&[LOCAL, "ana", "beto"]);
        p.set_table("", None);
        tap(&mut p, LOCAL, button::RIGHT);
        p.set_table("", None);
        assert_eq!([LOCAL, "ana", "beto"].map(|w| seat(&p, w)), [1, 2, 3]);
        p.tick(later(1000));
        // Pero si dos se cruzan, el cambio vale.
        p.set_table("", Some(true));
        tap(&mut p, LOCAL, button::RIGHT);
        tap(&mut p, "ana", button::LEFT);
        p.set_table("", Some(false));
        assert_eq!([LOCAL, "ana", "beto"].map(|w| seat(&p, w)), [2, 1, 3]);
    }

    #[test]
    fn quien_se_va_no_traba_la_mesa() {
        let mut p = table(&["ana", "beto"]);
        assert_eq!((seat(&p, "ana"), seat(&p, "beto")), (2, 3), "el 1 queda para quien está en el PC");
        p.set_table("ana", None);
        tap(&mut p, "ana", button::RIGHT);
        tap(&mut p, "ana", button::A);
        p.set_table("beto", None);
        assert_eq!((seat(&p, "ana"), seat(&p, "beto")), (3, 2));
        p.tick(later(1000));
        p.set_table("ana", None);
        p.release("ana", 0, true);
        p.release("beto", 0, true);
        assert_eq!(p.view(LOCAL)["done"], true);
        p.tick(later(1000));
        // Al volver recuperan los puestos que habían elegido.
        assert_eq!(p.claim("beto", 0, "beto", Arc::new(|_| {})), Ok(2));
        p.purge(Instant::now() + HOLD);
        assert_eq!(p.claim("ana", 0, "ana", Arc::new(|_| {})), Ok(3));
        p.set_table("ana", Some(true));
        p.tick(Instant::now() + ABANDONED);
        p.tick(later(1000));
        assert!(!p.table_open(), "si nadie decide, el juego sigue");
        p.release_all("ana");
        p.release_all("beto");
        p.set_table("ana", Some(true));
        assert!(!p.table_open(), "sin mandos no hay nada que cambiar");
    }

    #[test]
    fn se_nota_quien_esta_presionando() {
        let mut p = table(&["ana", "beto"]);
        // Un stick gastado, que descansa algo corrido, no es alguien jugando.
        p.apply("ana", 0, PadState { lx: 3000, ..Default::default() });
        assert!(!p.in_use("ana"));
        hold(&mut p, "ana", button::A);
        assert!(p.in_use("ana") && !p.in_use("beto"));
        // Un toque corto alcanza a verse.
        hold(&mut p, "ana", 0);
        assert!(p.in_use("ana"));
        std::thread::sleep(super::super::GLOW);
        assert!(!p.in_use("ana"));
        p.apply("beto", 0, PadState { ry: -20_000, ..Default::default() });
        std::thread::sleep(super::super::GLOW);
        assert!(p.in_use("beto"));
        p.release("beto", 0, true);
        assert!(!p.in_use("beto"));
    }

    #[test]
    fn la_vibracion_sigue_a_quien_maneja_el_puesto() {
        let felt: Arc<Mutex<Vec<&str>>> = Default::default();
        let mut p = table(&[]);
        for who in [LOCAL, "ana"] {
            let felt = felt.clone();
            p.claim(who, 0, who, Arc::new(move |r| if r.ms > 0 { felt.lock().unwrap().push(who) })).unwrap();
        }
        let shake = |p: &Pads| p.seats[&1].rumble.send(Rumble { strong: 1, weak: 1, ms: 100 });
        shake(&p);
        p.set_table("", Some(true));
        shake(&p);
        tap(&mut p, "ana", button::LEFT);
        tap(&mut p, "ana", button::A);
        p.set_table("", Some(false));
        p.tick(later(1000));
        shake(&p);
        assert_eq!(*felt.lock().unwrap(), [LOCAL, "ana"]);
        // Si lo comparten, la sienten los dos.
        all_to_one(&mut p, &["ana", LOCAL]);
        shake(&p);
        assert_eq!(felt.lock().unwrap()[2..], [LOCAL, "ana"]);
    }
}
