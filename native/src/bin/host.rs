//! Motor de JoyJoy para Linux. La app lo inicia sola; también funciona sin ella, desde una terminal.

#[cfg(target_os = "linux")]
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    use joyjoy::audio::{self, Muted};
    use joyjoy::linux::engine::{self, FromApp, Options, Unlinked};
    use joyjoy::linux::capture::Test;
    use joyjoy::linux::pair::{self, Saved};
    use std::io::BufRead;

    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "joyjoy=info,error".into());
    tracing_subscriber::fmt().with_env_filter(filter).with_target(false).with_ansi(false).with_writer(std::io::stderr).init();
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();

    let mut saved = Saved::load();
    let (mut server, mut test, mut managed) = (None, None, false);
    let mut mute = vec![];
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--server" => server = args.next(),
            // La app pregunta así si este motor funciona en este equipo.
            "--check" => return joyjoy::linux::capture::check(),
            "--test-source" => test = Some(Test { tone: true }),
            "--test-video" => test = Some(Test { tone: false }),
            "--mute" => mute.extend(args.next()),
            // Para cuando la app captura la pantalla con Chromium: solo el sonido.
            "--audio" => return audio::stream(),
            "--audio-apps" => return audio::print_apps(),
            // La app cierra nuestra entrada estándar al salir; así nunca queda compartiendo sola.
            "--managed" => managed = true,
            _ => {
                println!("Uso: joyjoy-host --server https://tu-servidor [--mute discord]");
                println!("  --mute app     tus amigos no oirán esa app; se puede repetir");
                println!("  --test-source  comparte una imagen y un tono de prueba en vez de tu pantalla");
                println!("  --test-video   comparte una imagen de prueba, con el sonido real");
                return Ok(());
            }
        }
    }
    let server = pair::check_server(&server.unwrap_or(if saved.server.is_empty() { "http://localhost:8787".into() } else { saved.server.clone() }))?;

    let token = match std::env::var("JOYJOY_TOKEN") {
        Ok(token) => token,
        Err(_) => {
            if saved.token.is_empty() || saved.server != server {
                saved.token = pair::pair(&server).await?;
                saved.server = server.clone();
                saved.save()?;
            }
            saved.token.clone()
        }
    };
    let muted = Muted::default();
    muted.set(mute);
    let (from_app, app) = tokio::sync::mpsc::unbounded_channel();
    let parent_gone = async {
        if !managed {
            return std::future::pending().await;
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            // Por aquí también llega lo que pide la app: apps silenciadas y la pantalla de puestos.
            for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                match serde_json::from_str::<FromApp>(&line) {
                    Ok(msg) => drop(from_app.send(msg)),
                    Err(e) => eprintln!("mensaje inválido: {e}"),
                }
            }
            let _ = tx.send(());
        });
        let _ = rx.await;
    };
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let result = tokio::select! {
        r = engine::run(Options { server, token, test, muted, managed }, app) => r,
        _ = tokio::signal::ctrl_c() => Ok(()),
        _ = terminate.recv() => Ok(()),
        _ = parent_gone => Ok(()),
    };
    if result.as_ref().is_err_and(|e| e.is::<Unlinked>()) && !managed {
        saved.token.clear();
        saved.save()?;
    }
    if let Err(e) = result {
        eprintln!("{e:#}");
        leave(2);
    }
    leave(0)
}

/// Sale sin esperar a los hilos de captura ni a la limpieza de las bibliotecas: el sistema libera todo.
/// La del driver de NVIDIA se traba para siempre si en ese momento se está cerrando el codificador.
#[cfg(target_os = "linux")]
fn leave(code: i32) -> ! {
    unsafe extern "C" {
        fn _exit(code: i32) -> !;
    }
    unsafe { _exit(code) }
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("En Windows abre la app de JoyJoy: este programa es solo para Linux.");
    std::process::exit(1);
}
