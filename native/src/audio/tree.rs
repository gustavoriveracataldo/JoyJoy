//! Windows captura un proceso junto con todos sus descendientes. Aquí se decide cuáles pedir
//! para oír a cada app una sola vez y no arrastrar a las silenciadas.

use std::collections::{HashMap, HashSet};

pub struct Process {
    pub parent: u32,
    pub key: String,
}
pub type Processes = HashMap<u32, Process>;

fn ancestors(all: &Processes, pid: u32) -> impl Iterator<Item = u32> {
    // Windows recicla los números, así que podría haber ciclos: se corta a los 32.
    std::iter::successors(all.get(&pid).map(|p| p.parent), |pid| all.get(pid).map(|p| p.parent)).take(32)
}

/// App a la que pertenece un proceso: su número y su nombre. Las ventanas web incrustadas son de quien las abrió.
pub fn owner(all: &Processes, pid: u32) -> Option<(u32, &str)> {
    const EMBEDDED: &str = "msedgewebview2";
    std::iter::once(pid).chain(ancestors(all, pid)).filter_map(|p| Some((p, all.get(&p)?.key.as_str()))).find(|(_, k)| *k != EMBEDDED)
}

/// Procesos que hay que capturar de entre los que tienen sonido.
pub fn choose(all: &Processes, sounding: &[u32], silenced: impl Fn(&str) -> bool) -> HashSet<u32> {
    let silenced = |pid: u32| owner(all, pid).is_none_or(|(_, key)| silenced(key));
    // Quien tenga por debajo una app silenciada no se puede capturar sin ella.
    let tainted: HashSet<u32> = all.keys().filter(|p| silenced(**p)).flat_map(|p| ancestors(all, *p)).collect();
    let wanted: HashSet<u32> = sounding.iter().copied().filter(|p| !silenced(*p) && !tainted.contains(p)).collect();
    wanted.iter().copied().filter(|p| !ancestors(all, *p).any(|a| wanted.contains(&a))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cada_app_una_vez_y_sin_las_silenciadas() {
        let all: Processes = [
            (1, 0, "explorer"),
            (10, 1, "discord"),
            (11, 10, "discord"),
            (20, 1, "steam"),
            (21, 20, "hades2"),
            (30, 1, "whatsapp"),
            (31, 30, "msedgewebview2"),
            (40, 1, "joyjoy"),
        ]
        .map(|(pid, parent, key)| (pid, Process { parent, key: key.into() }))
        .into();
        let choose = |sounding: &[u32], muted: &[&str]| {
            let mut pids: Vec<u32> = choose(&all, sounding, |k| k == "joyjoy" || muted.contains(&k)).into_iter().collect();
            pids.sort();
            pids
        };
        // Steam ya incluye al juego que abrió. JoyJoy nunca entra.
        assert_eq!(choose(&[11, 20, 21, 40], &[]), [11, 20]);
        assert_eq!(choose(&[11, 20, 21], &["discord"]), [20]);
        // Con Steam silenciado, el juego sigue sonando.
        assert_eq!(choose(&[11, 20, 21], &["steam"]), [11, 21]);
        // El Explorador arrastraría a Discord.
        assert_eq!(choose(&[1, 21], &["discord"]), [21]);
        assert_eq!(choose(&[31], &["whatsapp"]), [0u32; 0]);
        assert_eq!(choose(&[31, 99], &[]), [31]);
    }
}
