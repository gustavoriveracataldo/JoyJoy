//! Sonido de este PC, mezclado app por app. Así quedan fuera las que elijas (por ejemplo, Discord)
//! sin dejar de oírlas tú. JoyJoy nunca entra en la mezcla: si no, cada amigo se oiría a sí mismo.

mod mix;
#[cfg(any(windows, test))]
mod tree;

#[cfg(target_os = "linux")]
#[path = "pulse.rs"]
mod backend;
#[cfg(windows)]
#[path = "wasapi.rs"]
mod backend;

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const RATE: u32 = 48_000;
/// Cuadros estéreo de cada bloque: 10 ms.
pub const BLOCK: usize = 480;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct App {
    /// Nombre del programa en minúsculas y sin `.exe`: identifica a la app aunque se reinicie.
    pub key: String,
    pub name: String,
    /// Falso si tiene el sonido abierto pero en pausa.
    pub playing: bool,
    /// Dónde encontrar su icono: nombres con que el escritorio la conoce en Linux, su ejecutable en Windows.
    pub icon: Vec<String>,
}

/// Programas que ejecutan a otros: por sí solos no dicen qué app es.
const RUNTIMES: &[&str] = &["wine", "wine64", "wine-preloader", "wine64-preloader", "electron", "java", "python3", "node"];

fn key(program: &str) -> String {
    let key = program.trim().to_lowercase();
    key.strip_suffix(".exe").unwrap_or(&key).to_owned()
}

impl App {
    /// `program` es el ejecutable y `title` el nombre con que la app se presenta al sistema, si lo hace.
    fn new(program: Option<&str>, title: Option<&str>, playing: bool) -> Option<App> {
        let program = program.map(str::trim).filter(|p| !p.is_empty() && !RUNTIMES.contains(&key(p).as_str()));
        // Nombres de una librería de sonido, no de la app.
        let title = title.map(str::trim).filter(|t| {
            !t.is_empty() && *t != "WEBRTC VoiceEngine" && *t != "Chromium" && *t != "SDL Application" && !t.starts_with("ALSA plug-in")
        });
        let id = program.or(title)?;
        let shown = title.unwrap_or(id);
        let shown = if shown.to_lowercase().ends_with(".exe") { &shown[..shown.len() - 4] } else { shown };
        let mut letters = shown.chars();
        let name = letters.next().map(|c| c.to_uppercase().chain(letters).collect())?;
        Some(App { key: key(id), name, playing, icon: vec![] })
    }
}

/// Apps que no se transmiten. Se puede cambiar con la mezcla en marcha.
#[derive(Clone, Default)]
pub struct Muted(Arc<(Mutex<HashSet<String>>, AtomicU32)>);

impl Muted {
    pub fn set(&self, apps: impl IntoIterator<Item = String>) {
        *self.0.0.lock().unwrap() = apps.into_iter().map(|a| key(&a)).collect();
        self.0.1.fetch_add(1, Ordering::Release);
    }
    fn version(&self) -> u32 {
        self.0.1.load(Ordering::Acquire)
    }
    fn silences(&self, key: &str) -> bool {
        key.starts_with("joyjoy") || self.0.0.lock().unwrap().contains(key)
    }

    /// Aplica cada lista que llegue por `lines` hasta que se cierre: `{"muted":["discord"]}`.
    pub fn follow(&self, lines: impl BufRead, mut applied: impl FnMut()) {
        #[derive(Deserialize)]
        struct Line {
            muted: Vec<String>,
        }
        for line in lines.lines().map_while(Result::ok) {
            match serde_json::from_str::<Line>(&line) {
                Ok(line) => {
                    self.set(line.muted);
                    applied();
                }
                Err(e) => eprintln!("mensaje inválido: {e}"),
            }
        }
    }
}

/// Apps que ahora mismo tienen el sonido abierto.
pub fn apps() -> Result<Vec<App>> {
    let mut apps: Vec<App> = vec![];
    for app in backend::apps()?.into_iter().filter(|a| !a.key.starts_with("joyjoy")) {
        match apps.iter_mut().find(|a| a.key == app.key) {
            Some(known) => {
                known.playing |= app.playing;
                let new: Vec<String> = app.icon.into_iter().filter(|i| !known.icon.contains(i)).collect();
                known.icon.extend(new);
            }
            None => apps.push(app),
        }
    }
    apps.sort_by_key(|a| a.name.to_lowercase());
    Ok(apps)
}

/// Mezcla en marcha; se detiene al soltarla.
pub struct Capture(Arc<AtomicBool>);

impl Drop for Capture {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// Entrega un bloque de 10 ms a la vez, estéreo intercalado a 48 kHz, también cuando nada suena.
pub fn start(muted: Muted, mut on_block: impl FnMut(&[f32]) + Send + 'static) -> Result<Capture> {
    let stop = Arc::new(AtomicBool::new(false));
    std::thread::Builder::new().name("sonido".into()).spawn({
        let stop = stop.clone();
        move || {
            let mut warned = false;
            while !stop.load(Ordering::Relaxed) {
                // Si el sistema de sonido se reinicia, se vuelve a conectar.
                if let Err(e) = backend::run(&muted, &stop, &mut on_block) {
                    if !std::mem::replace(&mut warned, true) {
                        eprintln!("sonido: {e:#}");
                    }
                    std::thread::sleep(Duration::from_secs(1));
                }
            }
        }
    })?;
    Ok(Capture(stop))
}

/// `--audio-apps`: la lista en JSON, para que la app la muestre.
pub fn print_apps() -> Result<()> {
    println!("{}", serde_json::to_string(&apps()?)?);
    Ok(())
}

/// `--audio`: la mezcla por la salida estándar (f32 little-endian), para cuando la pantalla la captura Chromium.
/// Recibe las listas por la entrada, no emite nada antes de la primera y termina cuando se cierra.
pub fn stream() -> Result<()> {
    let muted = Muted::default();
    let mut capture = None;
    muted.follow(std::io::stdin().lock(), || {
        if capture.is_none() {
            capture = start(muted.clone(), |block| {
                let bytes: Vec<u8> = block.iter().flat_map(|s| s.to_le_bytes()).collect();
                let mut out = std::io::stdout().lock();
                if out.write_all(&bytes).and_then(|_| out.flush()).is_err() {
                    std::process::exit(0);
                }
            })
            .map_err(|e| eprintln!("sonido: {e:#}"))
            .ok();
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cada_app_se_reconoce_por_su_programa() {
        let app = |program: &str, title: &str| App::new(Some(program), Some(title), true).map(|a| (a.key, a.name));
        let is = |key: &str, name: &str| Some((key.to_owned(), name.to_owned()));
        assert_eq!(app("Discord", "WEBRTC VoiceEngine"), is("discord", "Discord"));
        assert_eq!(app("Discord.exe", ""), is("discord", "Discord"));
        assert_eq!(app("firefox", "Firefox"), is("firefox", "Firefox"));
        // En Wine y Proton el programa es siempre el mismo: vale el nombre del juego.
        assert_eq!(app("wine64-preloader", "Hades2.exe"), is("hades2", "Hades2"));
        assert_eq!(app("electron", "JoyJoy"), is("joyjoy", "JoyJoy"));
        assert_eq!(app("mpv", "ALSA plug-in [mpv]"), is("mpv", "Mpv"));
        assert_eq!(App::new(None, None, true), None);
    }

    #[test]
    fn la_lista_se_cambia_por_la_entrada_y_joyjoy_nunca_suena() {
        let muted = Muted::default();
        assert!(muted.silences("joyjoy") && !muted.silences("discord"));
        let mut times = 0;
        muted.follow("{\"muted\":[\"Discord.exe\"]}\nbasura\n".as_bytes(), || times += 1);
        assert!(muted.silences("discord") && muted.silences("joyjoy") && !muted.silences("firefox"));
        assert_eq!((times, muted.version()), (1, 1));
    }
}
