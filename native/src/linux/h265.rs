//! H.265 sobre RTP (RFC 7798): parámetros agrupados en un paquete y cuadros grandes en fragmentos.
//! El de la biblioteca webrtc no separa bien lo que entregan algunos codificadores.

use bytes::{BufMut, Bytes, BytesMut};
use webrtc::rtp::packetizer::Payloader;

type Result<T> = std::result::Result<T, webrtc::rtp::Error>;

const AGGREGATION: u8 = 48;
const FRAGMENT: u8 = 49;
/// Separadores y relleno: no aportan nada a quien recibe.
const USELESS: [u8; 2] = [35, 38];

#[derive(Clone, Debug)]
pub struct H265Payloader;

/// Unidades de un fotograma en Annex B, con separadores de 3 o 4 bytes.
fn units(data: &Bytes) -> Vec<Bytes> {
    let starts: Vec<usize> = memchr::memmem::find_iter(data, &[0, 0, 1]).collect();
    let ends = starts.iter().skip(1).copied().chain([data.len()]);
    starts
        .iter()
        .zip(ends)
        .map(|(start, end)| {
            // Los ceros finales son del separador siguiente: una unidad nunca termina en cero.
            let unit = &data[start + 3..end];
            let len = unit.iter().rposition(|b| *b != 0).map_or(0, |i| i + 1);
            data.slice(start + 3..start + 3 + len)
        })
        .filter(|u| u.len() > 2 && !USELESS.contains(&kind(u)))
        .collect()
}

fn kind(unit: &[u8]) -> u8 {
    unit[0] >> 1 & 0x3f
}
/// La cabecera de una unidad, con otro tipo.
fn header(unit: &[u8], kind: u8) -> [u8; 2] {
    [unit[0] & 0x81 | kind << 1, unit[1]]
}

fn flush(group: &mut Vec<Bytes>, out: &mut Vec<Bytes>) {
    match &group[..] {
        [] => {}
        [one] => out.push(one.clone()),
        many => {
            let mut packet = BytesMut::new();
            packet.put_slice(&header(&many[0], AGGREGATION));
            for unit in many {
                packet.put_u16(unit.len() as u16);
                packet.put_slice(unit);
            }
            out.push(packet.freeze());
        }
    }
    group.clear();
}

impl Payloader for H265Payloader {
    fn payload(&mut self, mtu: usize, data: &Bytes) -> Result<Vec<Bytes>> {
        let mut out = vec![];
        let mut group: Vec<Bytes> = vec![];
        let mut size = 2;
        for unit in units(data) {
            if unit.len() <= mtu {
                if size + 2 + unit.len() > mtu {
                    flush(&mut group, &mut out);
                    size = 2;
                }
                size += 2 + unit.len();
                group.push(unit);
                continue;
            }
            flush(&mut group, &mut out);
            size = 2;
            // Tres bytes de cabecera por fragmento; la de la unidad se reconstruye al otro lado.
            let body = &unit[2..];
            let last = body.len().div_ceil(mtu - 3) - 1;
            for (i, part) in body.chunks(mtu - 3).enumerate() {
                let mut packet = BytesMut::with_capacity(mtu);
                packet.put_slice(&header(&unit, FRAGMENT));
                packet.put_u8(((i == 0) as u8) << 7 | ((i == last) as u8) << 6 | kind(&unit));
                packet.put_slice(part);
                out.push(packet.freeze());
            }
        }
        flush(&mut group, &mut out);
        Ok(out)
    }

    fn clone_to(&self) -> Box<dyn Payloader + Send + Sync> {
        Box::new(self.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Lo inverso, como lo haría quien recibe.
    fn reassemble(packets: &[Bytes]) -> Vec<Vec<u8>> {
        let mut units: Vec<Vec<u8>> = vec![];
        for p in packets {
            match kind(p) {
                AGGREGATION => {
                    let mut rest = &p[2..];
                    while !rest.is_empty() {
                        let len = u16::from_be_bytes([rest[0], rest[1]]) as usize;
                        units.push(rest[2..2 + len].to_vec());
                        rest = &rest[2 + len..];
                    }
                }
                FRAGMENT => {
                    if p[2] & 0x80 != 0 {
                        units.push(header(p, p[2] & 0x3f).to_vec());
                    }
                    units.last_mut().unwrap().extend_from_slice(&p[3..]);
                }
                _ => units.push(p.to_vec()),
            }
        }
        units
    }

    #[test]
    fn un_fotograma_llega_entero() {
        let unit = |kind: u8, len: usize| [&[kind << 1, 1][..], &vec![0xAB; len]].concat();
        // VPS, SPS, PPS y un fotograma clave, con separadores mezclados. El tamaño justo prueba el último fragmento.
        let sent = [unit(32, 20), unit(33, 40), unit(34, 6), unit(20, 97 * 5), unit(1, 30)];
        let data = [&[0, 0, 0, 1, 70, 1, 0x50][..], &[0, 0, 0, 1], &sent[0], &[0, 0, 1], &sent[1], &[0, 0, 0, 1], &sent[2], &[0, 0, 1], &sent[3], &[0, 0, 1], &sent[4]].concat();
        let packets = H265Payloader.payload(100, &data.into()).unwrap();
        assert!(packets.iter().all(|p| p.len() <= 100));
        assert_eq!(packets.len(), 1 + 5 + 1);
        let marks: Vec<u8> = packets[1..6].iter().map(|p| p[2] >> 6).collect();
        assert_eq!(marks, [2, 0, 0, 0, 1]);
        assert_eq!(reassemble(&packets), sent);
    }
}
