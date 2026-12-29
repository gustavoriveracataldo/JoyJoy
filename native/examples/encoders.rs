//! Auxiliar de pruebas: codifica una imagen conocida con un codificador concreto y escribe los paquetes RTP
//! en un archivo (RFC 4571), para comprobar con otro programa que se pueden decodificar.
//! Uso: encoders <h264|h265|av1> <archivo> [ancho alto]

#[cfg(target_os = "linux")]
fn main() -> anyhow::Result<()> {
    use joyjoy::linux::{codec::Codec, encoder::{Encoder, Format}};
    use std::io::Write;
    use std::time::Instant;
    use webrtc::rtp::{header::Header, packet::Packet};
    use webrtc::util::Marshal;

    let args: Vec<String> = std::env::args().collect();
    let codec = match args.get(1).map(String::as_str) {
        Some("h265") => Codec::H265,
        Some("av1") => Codec::Av1,
        _ => Codec::H264,
    };
    let size = |i: usize, dflt| args.get(i).and_then(|s| s.parse().ok()).unwrap_or(dflt);
    let (w, h) = (size(3, 1920usize), size(4, 1080usize));
    let mut out = std::io::BufWriter::new(std::fs::File::create(args.get(2).map_or("/dev/null", |s| s))?);
    let mut encoder = Encoder::open(codec, Format::new(w as u32, h as u32, 0, 60), 20_000, &[])?;
    let mut payloader = codec.payloader();
    // Mitad roja, mitad azul, con una franja blanca que se mueve.
    let mut image = vec![0u8; w * h * 4];
    let (mut sequence, mut slowest, mut total, mut bytes, mut late) = (0u16, 0.0f64, 0.0f64, 0, 0);
    const FRAMES: usize = 120;
    for n in 0..FRAMES {
        for (i, p) in image.chunks_exact_mut(4).enumerate() {
            let (x, y) = (i % w, i / w);
            let c = if y > h * 3 / 4 && (x + w - n * 8 % w) % w < 60 { [255, 255, 255] } else if x < w / 2 { [30, 30, 200] } else { [200, 60, 30] };
            p[..3].copy_from_slice(&c);
        }
        let start = Instant::now();
        let packet = encoder.encode(&image, w * 4, n == 60)?.map(|(d, key)| (d.to_vec(), key));
        let ms = start.elapsed().as_secs_f64() * 1000.0;
        if n > 2 {
            slowest = slowest.max(ms);
            total += ms;
        }
        let Some((data, key)) = packet else { late += 1; continue };
        anyhow::ensure!(key == (n == 0 || n == 60) || late > 0, "fotograma clave inesperado en {n}");
        bytes += data.len();
        let payloads = payloader.payload(1160, &data.into())?;
        let last = payloads.len() - 1;
        for (i, payload) in payloads.into_iter().enumerate() {
            let header = Header { version: 2, payload_type: 102, marker: i == last, sequence_number: sequence, timestamp: n as u32 * 1500, ssrc: 1, ..Default::default() };
            sequence = sequence.wrapping_add(1);
            let raw = Packet { header, payload }.marshal()?;
            out.write_all(&(raw.len() as u16).to_be_bytes())?;
            out.write_all(&raw)?;
        }
    }
    println!("{} con {}: {:.1} ms de media, {slowest:.1} ms el peor, {} KB, {late} sin salida", codec.label(), encoder.name, total / (FRAMES - 3) as f64, bytes / 1024);
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn main() {}
