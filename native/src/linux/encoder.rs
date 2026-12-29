//! Envoltorio seguro de `encoder.c`.

use anyhow::{Result, bail};
use std::ffi::{CString, c_char, c_int, c_void};
use std::ptr::NonNull;

unsafe extern "C" {
    fn jj_enc_open(name: *const c_char, in_w: c_int, in_h: c_int, out_w: c_int, out_h: c_int, fps: c_int, kbps: c_int, error: *mut c_int) -> *mut c_void;
    fn jj_enc_encode(e: *mut c_void, data: *const u8, stride: c_int, want_key: c_int, out: *mut *const u8, out_len: *mut c_int, is_key: *mut c_int) -> c_int;
    fn jj_enc_rate(e: *mut c_void, kbps: c_int);
    fn jj_enc_close(e: *mut c_void);
    fn jj_strerror(code: c_int, buf: *mut c_char, len: c_int);
    fn jj_quiet();
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Format {
    pub in_w: u32,
    pub in_h: u32,
    pub out_w: u32,
    pub out_h: u32,
    pub fps: u32,
}

impl Format {
    /// Tamaño de salida: respeta la proporción, no agranda y usa siempre medidas pares.
    pub fn new(in_w: u32, in_h: u32, max_height: u32, fps: u32) -> Self {
        let (mut w, mut h) = (in_w, in_h);
        if max_height > 0 && in_h > max_height {
            (w, h) = ((in_w * max_height + in_h / 2) / in_h, max_height);
        }
        Format { in_w, in_h, out_w: w & !1, out_h: h & !1, fps }
    }
}

pub struct Encoder {
    raw: NonNull<c_void>,
    pub name: &'static str,
    pub format: Format,
}

// SAFETY: el contexto de libavcodec no está atado a un hilo; solo se usa desde uno a la vez (`&mut self`).
unsafe impl Send for Encoder {}

fn message(code: c_int) -> String {
    let mut buf = [0u8; 128];
    // SAFETY: el búfer es válido y av_strerror siempre lo termina en cero.
    unsafe { jj_strerror(code, buf.as_mut_ptr().cast(), buf.len() as c_int) };
    String::from_utf8_lossy(buf.split(|b| *b == 0).next().unwrap_or_default()).into_owned()
}

impl Encoder {
    /// Prueba NVENC y, si no está disponible, recurre al procesador.
    pub fn open(format: Format, kbps: u32) -> Result<Self> {
        // SAFETY: solo cambia el nivel de registro global.
        unsafe { jj_quiet() };
        let mut errors = Vec::new();
        for name in ["h264_nvenc", "libx264", "libopenh264"] {
            let c_name = CString::new(name)?;
            let mut error = 0;
            // SAFETY: argumentos válidos; el puntero devuelto se comprueba antes de usarlo.
            let raw = unsafe {
                jj_enc_open(
                    c_name.as_ptr(),
                    format.in_w as c_int,
                    format.in_h as c_int,
                    format.out_w as c_int,
                    format.out_h as c_int,
                    format.fps as c_int,
                    kbps as c_int,
                    &mut error,
                )
            };
            if let Some(raw) = NonNull::new(raw) {
                return Ok(Encoder { raw, name, format });
            }
            errors.push(format!("{name}: {}", message(error)));
        }
        bail!("ningún codificador de video funciona ({})", errors.join("; "))
    }

    pub fn set_kbps(&mut self, kbps: u32) {
        // SAFETY: `raw` es válido mientras viva `self`.
        unsafe { jj_enc_rate(self.raw.as_ptr(), kbps as c_int) }
    }

    /// Codifica una imagen BGRx. Devuelve los datos H.264 y si es un fotograma clave.
    pub fn encode(&mut self, data: &[u8], stride: usize, want_key: bool) -> Result<Option<(&[u8], bool)>> {
        if stride < self.format.in_w as usize * 4 || data.len() < stride * self.format.in_h as usize {
            bail!("imagen incompleta");
        }
        let (mut out, mut len, mut key) = (std::ptr::null(), 0, 0);
        // SAFETY: el tamaño de `data` se comprobó arriba; C solo la lee durante la llamada.
        let r = unsafe { jj_enc_encode(self.raw.as_ptr(), data.as_ptr(), stride as c_int, want_key as c_int, &mut out, &mut len, &mut key) };
        if r < 0 {
            bail!("error al codificar: {}", message(r));
        }
        if len == 0 {
            return Ok(None);
        }
        // SAFETY: C garantiza `len` bytes válidos hasta la próxima llamada, que exige `&mut self`.
        Ok(Some((unsafe { std::slice::from_raw_parts(out, len as usize) }, key != 0)))
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        // SAFETY: se libera una sola vez.
        unsafe { jj_enc_close(self.raw.as_ptr()) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tamano_de_salida() {
        let f = |w, h, max| {
            let f = Format::new(w, h, max, 60);
            (f.out_w, f.out_h)
        };
        assert_eq!(f(2560, 1440, 1080), (1920, 1080));
        assert_eq!(f(3440, 1440, 1080), (2580, 1080));
        assert_eq!(f(1920, 1080, 0), (1920, 1080));
        assert_eq!(f(1280, 720, 1080), (1280, 720));
        assert_eq!(f(1367, 769, 0), (1366, 768));
    }
}
