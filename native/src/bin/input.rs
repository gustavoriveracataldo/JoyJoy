//! Programa auxiliar de la app: recibe por stdin lo que envían los amigos y lo aplica en este PC.
//! Un objeto JSON por línea en ambos sentidos. Termina cuando la app cierra stdin.

use joyjoy::input::{Guest, Perms, Shared};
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
    Open { peer: String, identity: String, perms: Perms },
    Perms { peer: String, perms: Perms },
    /// Estado de mando: los 16 bytes del paquete.
    Pad { peer: String, b: Vec<u8> },
    Input { peer: String, d: String },
    Ctl { peer: String, d: String },
    Close { peer: String, #[serde(default)] forget: bool },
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
    std::thread::spawn({
        let (guests, shared) = (guests.clone(), shared.clone());
        move || loop {
            std::thread::sleep(Duration::from_millis(500));
            guests.lock().unwrap().values_mut().for_each(Guest::tick);
            shared.pads.lock().unwrap().purge(Instant::now());
        }
    });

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
            Msg::Hello => emit(json!({"t": "ready", "padProblem": joyjoy::input::pad_problem()})),
            Msg::Open { peer, identity, perms } => {
                let id = peer.clone();
                let out = Arc::new(move |d: String| emit(json!({"t": "ctl", "peer": id, "d": d})));
                guests.insert(peer, Guest::new(&identity, perms, shared.clone(), out));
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
