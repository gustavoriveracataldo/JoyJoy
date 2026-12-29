//! Configuración guardada y vinculación de este PC con una cuenta.

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Saved {
    pub server: String,
    pub token: String,
    /// Permite volver a compartir la misma pantalla sin que el escritorio pregunte de nuevo.
    pub screen_token: Option<String>,
}

fn path() -> Result<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .context("no se encontró la carpeta de configuración")?;
    Ok(base.join("joyjoy/host.json"))
}

impl Saved {
    pub fn load() -> Self {
        path().ok().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
    pub fn save(&self) -> Result<()> {
        let path = path()?;
        std::fs::create_dir_all(path.parent().unwrap())?;
        let tmp = path.with_extension("tmp");
        // Contiene credenciales: solo lo puede leer su dueño.
        let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
        file.write_all(&serde_json::to_vec_pretty(self)?)?;
        std::fs::rename(tmp, path)?;
        Ok(())
    }
}

/// Solo se admite HTTP sin cifrar hacia este mismo equipo.
pub fn check_server(url: &str) -> Result<String> {
    let url = url.trim().trim_end_matches('/');
    let local = ["http://localhost", "http://127.0.0.1", "http://[::1]"]
        .iter()
        .any(|p| url.strip_prefix(p).is_some_and(|rest| rest.is_empty() || rest.starts_with(':')));
    if !local && !url.starts_with("https://") {
        bail!("la dirección del servidor debe empezar con https:// ({url})");
    }
    Ok(url.into())
}

async fn post(client: &reqwest::Client, url: String, body: Value) -> Result<Value> {
    let response = client.post(url).json(&body).send().await.context("no se pudo contactar al servidor")?;
    let ok = response.status().is_success();
    let body: Value = response.json().await.context("respuesta inesperada del servidor")?;
    if !ok {
        bail!("{}", body["error"].as_str().unwrap_or("el servidor rechazó la petición"));
    }
    Ok(body)
}

pub async fn pair(server: &str) -> Result<String> {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build()?;
    let name = std::fs::read_to_string("/etc/hostname").unwrap_or_default();
    let start = post(&client, format!("{server}/api/pair/start"), json!({ "name": name.trim() })).await?;
    let (Some(code), Some(secret)) = (start["code"].as_str(), start["secret"].as_str()) else { bail!("respuesta inesperada del servidor") };
    println!("\n  Para vincular este PC abre:\n\n    {server}/pair?code={code}\n\n  Código: {code}  (vence en 10 minutos)\n");
    loop {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let poll = post(&client, format!("{server}/api/pair/poll"), json!({ "secret": secret })).await?;
        if let Some(token) = poll["token"].as_str() {
            println!("  PC vinculado.\n");
            return Ok(token.into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::check_server;

    #[test]
    fn exige_https_salvo_en_local() {
        assert_eq!(check_server("https://joy.example/").unwrap(), "https://joy.example");
        assert!(check_server("http://localhost:8787").is_ok());
        assert!(check_server("http://127.0.0.1").is_ok());
        assert!(check_server("http://joy.example").is_err());
        assert!(check_server("http://localhost.malo.example").is_err());
    }
}
