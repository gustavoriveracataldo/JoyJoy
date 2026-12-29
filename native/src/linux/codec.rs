//! Formatos de video: con qué se codifica cada uno y cómo viaja.

use super::h265::H265Payloader;
use serde::{Deserialize, Serialize};
use webrtc::api::media_engine::{MIME_TYPE_AV1, MIME_TYPE_H264, MIME_TYPE_HEVC};
use webrtc::rtp::codecs::{av1::Av1Payloader, h264::H264Payloader};
use webrtc::rtp::packetizer::Payloader;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Codec {
    /// El único que toda app y todo navegador puede recibir.
    #[default]
    H264,
    H265,
    Av1,
}

impl Codec {
    pub const ALL: [Codec; 3] = [Codec::H264, Codec::H265, Codec::Av1];

    pub fn label(self) -> &'static str {
        match self {
            Codec::H264 => "H.264",
            Codec::H265 => "H.265",
            Codec::Av1 => "AV1",
        }
    }

    /// Codificadores en orden de preferencia: NVIDIA, luego AMD e Intel. El procesador solo da abasto con H.264.
    pub fn encoders(self) -> Vec<&'static str> {
        let all: &[&str] = match self {
            Codec::H264 => &["h264_nvenc", "h264_vaapi", "h264_vulkan", "libx264", "libopenh264"],
            Codec::H265 => &["hevc_nvenc", "hevc_vaapi", "hevc_vulkan"],
            Codec::Av1 => &["av1_nvenc", "av1_vaapi", "av1_vulkan"],
        };
        // Para las pruebas: usar solo los indicados, incluido AV1 en el procesador.
        match std::env::var("JOYJOY_ENCODERS") {
            Ok(only) => {
                let extra = if self == Codec::Av1 { &["libaom-av1"][..] } else { &[] };
                all.iter().chain(extra).copied().filter(|n| only.split(',').any(|o| o == *n)).collect()
            }
            Err(_) => all.to_vec(),
        }
    }

    pub fn payloader(self) -> Box<dyn Payloader + Send + Sync> {
        match self {
            Codec::H264 => Box::new(H264Payloader::default()),
            Codec::H265 => Box::new(H265Payloader),
            Codec::Av1 => Box::new(Av1Payloader::default()),
        }
    }

    pub fn payload_type(self) -> u8 {
        102 + self as u8 * 2
    }

    pub fn capability(self) -> RTCRtpCodecCapability {
        let (mime, fmtp) = match self {
            // Perfil que aceptan todos los navegadores.
            Codec::H264 => (MIME_TYPE_H264, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"),
            // Main, nivel 5.2: alcanza para 4K a 120 FPS.
            Codec::H265 => (MIME_TYPE_HEVC, "level-id=156;profile-id=1;tier-flag=0;tx-mode=SRST"),
            Codec::Av1 => (MIME_TYPE_AV1, "level-idx=13;profile=0;tier=0"),
        };
        RTCRtpCodecCapability { mime_type: mime.into(), clock_rate: 90_000, sdp_fmtp_line: fmtp.into(), ..Default::default() }
    }
}
