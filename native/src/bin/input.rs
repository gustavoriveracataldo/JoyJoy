//! Programa auxiliar de la app: recibe por stdin lo que envían los amigos y lo aplica en este PC.
//! Un objeto JSON por línea en ambos sentidos. Termina cuando la app cierra stdin.

use joyjoy::input::{Guest, Perms, Shared, TICK, Watch};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Msg {
    /// Pregunta si este PC puede recibir mandos.
    Hello,
    Open { peer: String, identity: String, #[serde(default)] name: String, perms: Perms },
    Perms { peer: String, perms: Perms },
    /// Estado de mando: los 16 bytes del paquete.
    Pad { peer: String, b: Vec<u8> },
    Input { peer: String, d: String },
    Ctl { peer: String, d: String },
    Close { peer: String, #[serde(default)] forget: bool },
    /// Combinación que abre la mesa, y si los mandos de este PC participan (solo en Linux).
    Settings { combo: u32, #[serde(default)] own: bool, #[serde(default)] host: String },
    /// Abrir o cerrar la mesa desde la app.
    Table { #[serde(default)] open: Option<bool> },
}

fn emit(value: serde_json::Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}").and_then(|_| out.flush());
}

fn main() -> anyhow::Result<()> {
    #[cfg(windows)]
    match std::env::args().nth(1).as_deref() {
        Some("--audio") => return joyjoy::audio::stream(),
        Some("--audio-apps") => return joyjoy::audio::print_apps(),
        _ => {}
    }
    // Los mandos virtuales de Linux necesitan tokio; en los demás sistemas no hace falta.
    #[cfg(target_os = "linux")]
    let runtime = tokio::runtime::Runtime::new()?;
    #[cfg(target_os = "linux")]
    let _guard = runtime.enter();

    let shared = Shared::default();
    let guests: Arc<Mutex<HashMap<String, Guest>>> = Default::default();
    let problem: Arc<Mutex<Option<String>>> = Default::default();
    std::thread::spawn({
        let (guests, shared, problem) = (guests.clone(), shared.clone(), problem.clone());
        #[cfg(target_os = "linux")]
        let runtime = runtime.handle().clone();
        move || {
            // Desde aquí también se crean mandos, al reintentar.
            #[cfg(target_os = "linux")]
            let _guard = runtime.enter();
            let mut watch = Watch::default();
            let mut looked = Instant::now();
            loop {
                std::thread::sleep(TICK);
                // El permiso puede llegar después: al activarlo desde la app, o un instante después de iniciar sesión.
                if looked.elapsed() > Duration::from_secs(1) {
                    looked = Instant::now();
                    let mut guests = guests.lock().unwrap();
                    let mut problem = problem.lock().unwrap();
                    if problem.is_some() && joyjoy::input::pad_problem().is_none() {
                        *problem = None;
                        emit(json!({"t": "ready", "padProblem": null}));
                        guests.values_mut().for_each(Guest::retry);
                    }
                }
                let news = watch.look(&shared);
                news.table.into_iter().for_each(emit);
                news.seats.into_iter().for_each(|seats| emit(json!({"t": "seats", "seats": seats})));
                news.active.into_iter().for_each(|on| emit(json!({"t": "active", "on": on})));
                for (peer, guest) in guests.lock().unwrap().iter_mut() {
                    if guest.tick() {
                        emit(json!({"t": "slots", "peer": peer, "slots": guest.slots()}));
                    }
                    if let Some(on) = guest.activity() {
                        emit(json!({"t": "active", "peer": peer, "on": on}));
                    }
                }
            }
        }
    });
    #[cfg(target_os = "linux")]
    let mut local = None;

    for line in std::io::stdin().lock().lines() {
        let line = line?;
        let msg = match serde_json::from_str(&line) {
            Ok(msg) => msg,
            Err(e) => {
                eprintln!("mensaje inválido: {e}");
                continue;
            }
        };
        let mut guests = guests.lock().unwrap();
        match msg {
            Msg::Hello => {
                let mut problem = problem.lock().unwrap();
                *problem = joyjoy::input::pad_problem();
                emit(json!({"t": "ready", "padProblem": *problem}));
            }
            Msg::Settings { combo, own, host } => {
                shared.pads.lock().unwrap().set_combo(combo);
                shared.pads.lock().unwrap().set_host(host);
                #[cfg(target_os = "linux")]
                match own {
                    true if local.is_none() => local = Some(joyjoy::input::Local::start(shared.clone())),
                    false => local = None,
                    _ => {}
                }
                #[cfg(not(target_os = "linux"))]
                let _ = own;
            }
            Msg::Table { open } => shared.pads.lock().unwrap().set_table("", open),
            Msg::Open { peer, identity, name, perms } => {
                let id = peer.clone();
                let out = Arc::new(move |d: String| emit(json!({"t": "ctl", "peer": id, "d": d})));
                guests.insert(peer, Guest::new(&identity, &name, perms, shared.clone(), out));
            }
            Msg::Close { peer, forget } => {
                if let Some(mut guest) = guests.remove(&peer) {
                    guest.close(forget);
                }
            }
            Msg::Pad { peer, b } => {
                if let Some(guest) = guests.get_mut(&peer) {
                    guest.on_pad(&b);
                }
            }
            Msg::Input { peer, d } => {
                if let Some(guest) = guests.get_mut(&peer) {
                    guest.on_input(&d);
                }
            }
            Msg::Ctl { peer, d } => {
                if let Some(guest) = guests.get_mut(&peer) {
                    if guest.on_ctl(&d) {
                        emit(json!({"t": "slots", "peer": peer, "slots": guest.slots()}));
                    }
                }
            }
            Msg::Perms { peer, perms } => {
                if let Some(guest) = guests.get_mut(&peer) {
                    guest.set_perms(perms);
                    emit(json!({"t": "slots", "peer": peer, "slots": guest.slots()}));
                }
            }
        }
    }
    guests.lock().unwrap().clear();
    Ok(())
}
