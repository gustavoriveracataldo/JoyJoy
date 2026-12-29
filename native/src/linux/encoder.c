// Codificador de video de baja latencia sobre libavcodec: por hardware con NVENC (NVIDIA), VAAPI (AMD e Intel) o Vulkan,
// o en el procesador. Entra una imagen BGRx y sale un fotograma completo (Annex B, u OBU en AV1), sin cola de espera.
#include <errno.h>
#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
#include <libavutil/imgutils.h>
#include <libavutil/opt.h>
#include <libswscale/swscale.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef struct {
    AVCodecContext *ctx;
    AVFrame *frame;   // imagen convertida (solo si hace falta escalar o convertir)
    AVFrame *direct;  // apunta a la imagen de entrada, sin copiarla
    AVFrame *surface; // la misma imagen en la memoria de la GPU (VAAPI y Vulkan)
    AVPacket *pkt;
    struct SwsContext *sws;
    int in_w, in_h, fps;
    int64_t pts;
} Enc;

static void no_free(void *opaque, uint8_t *data) { (void)opaque; (void)data; }

static void set_rate(AVCodecContext *c, int fps, int kbps) {
    c->bit_rate = (int64_t)kbps * 1000;
    c->rc_max_rate = c->bit_rate;
    // Búfer de unos 2 fotogramas: impide que un fotograma clave llegue como una ráfaga enorme.
    c->rc_buffer_size = (int)(c->bit_rate * 2 / fps);
}

void jj_enc_close(Enc *e) {
    if (!e) return;
    // Antes que el codificador: el paquete y la imagen pueden estar en memoria suya de la GPU.
    av_packet_free(&e->pkt);
    av_frame_free(&e->surface);
    av_frame_free(&e->frame);
    av_frame_free(&e->direct);
    avcodec_free_context(&e->ctx);
    sws_freeContext(e->sws);
    av_free(e);
}

// Reserva en la GPU las imágenes que leerá el codificador.
static int use_gpu(AVCodecContext *c, enum AVHWDeviceType type, const char *device) {
    AVBufferRef *gpu = NULL;
    int r = av_hwdevice_ctx_create(&gpu, type, device, NULL, 0);
    if (r < 0) return r;
    AVBufferRef *frames = av_hwframe_ctx_alloc(gpu);
    av_buffer_unref(&gpu);
    if (!frames) return AVERROR(ENOMEM);
    AVHWFramesContext *f = (AVHWFramesContext *)frames->data;
    f->format = type == AV_HWDEVICE_TYPE_VAAPI ? AV_PIX_FMT_VAAPI : AV_PIX_FMT_VULKAN;
    f->sw_format = AV_PIX_FMT_NV12;
    f->width = c->width;
    f->height = c->height;
    f->initial_pool_size = type == AV_HWDEVICE_TYPE_VAAPI ? 8 : 0;
    if ((r = av_hwframe_ctx_init(frames)) < 0) {
        av_buffer_unref(&frames);
        return r;
    }
    c->pix_fmt = f->format;
    c->hw_frames_ctx = frames;
    return 0;
}

// Convierte y escala en varios hilos: en uno solo, a 1440p, se iría más de la mitad del tiempo de cada fotograma.
static struct SwsContext *converter(int in_w, int in_h, int out_w, int out_h, enum AVPixelFormat out) {
    struct SwsContext *s = sws_alloc_context();
    if (!s) return NULL;
    av_opt_set_int(s, "srcw", in_w, 0);
    av_opt_set_int(s, "srch", in_h, 0);
    av_opt_set_int(s, "src_format", AV_PIX_FMT_BGR0, 0);
    av_opt_set_int(s, "dstw", out_w, 0);
    av_opt_set_int(s, "dsth", out_h, 0);
    av_opt_set_int(s, "dst_format", out, 0);
    av_opt_set_int(s, "sws_flags", SWS_BILINEAR, 0);
    av_opt_set_int(s, "threads", 3, 0);
    if (sws_init_context(s, NULL, NULL) < 0) {
        sws_freeContext(s);
        return NULL;
    }
    return s;
}

static Enc *open_on(const char *name, const char *device, int in_w, int in_h, int out_w, int out_h, int fps, int kbps, int *error) {
    *error = AVERROR(ENOMEM);
    const AVCodec *codec = avcodec_find_encoder_by_name(name);
    if (!codec) {
        *error = AVERROR_ENCODER_NOT_FOUND;
        return NULL;
    }
    int nvenc = strstr(name, "nvenc") != NULL, vaapi = strstr(name, "vaapi") != NULL, vulkan = strstr(name, "vulkan") != NULL;
    int gpu = vaapi || vulkan;
    Enc *e = av_mallocz(sizeof *e);
    if (!e) return NULL;
    e->in_w = in_w;
    e->in_h = in_h;
    e->fps = fps;
    e->ctx = avcodec_alloc_context3(codec);
    e->pkt = av_packet_alloc();
    e->direct = av_frame_alloc();
    e->surface = av_frame_alloc();
    if (!e->ctx || !e->pkt || !e->direct || !e->surface) goto fail;

    AVCodecContext *c = e->ctx;
    c->width = out_w;
    c->height = out_h;
    // NVENC acepta RGB y lo convierte en la GPU; los demás necesitan YUV.
    enum AVPixelFormat input = nvenc ? AV_PIX_FMT_BGR0 : gpu ? AV_PIX_FMT_NV12 : AV_PIX_FMT_YUV420P;
    c->pix_fmt = input;
    c->time_base = (AVRational){1, fps};
    c->framerate = (AVRational){fps, 1};
    c->max_b_frames = 0;
    c->color_range = AVCOL_RANGE_MPEG;
    if (!nvenc) {
        c->colorspace = AVCOL_SPC_BT709;
        c->color_primaries = AVCOL_PRI_BT709;
        c->color_trc = AVCOL_TRC_BT709;
    }
    set_rate(c, fps, kbps);
    if (nvenc) {
        c->gop_size = -1;  // sin fotogramas clave periódicos: solo cuando alguien los necesita
        av_opt_set(c->priv_data, "preset", "p3", 0);
        av_opt_set(c->priv_data, "tune", "ull", 0);
        av_opt_set(c->priv_data, "rc", "cbr", 0);
        if (codec->id == AV_CODEC_ID_H264) av_opt_set(c->priv_data, "profile", "baseline", 0);
        av_opt_set_int(c->priv_data, "zerolatency", 1, 0);
        av_opt_set_int(c->priv_data, "delay", 0, 0);
        av_opt_set_int(c->priv_data, "forced-idr", 1, 0);
    } else if (gpu) {
        c->gop_size = 1 << 15;  // el máximo que admiten; son varios minutos
        // Con Vulkan se deja el perfil del driver: algunos fallan al pedir uno.
        if (codec->id == AV_CODEC_ID_H264 && vaapi) av_opt_set(c->priv_data, "profile", "constrained_baseline", 0);
        av_opt_set_int(c->priv_data, "async_depth", 1, 0);  // entrega cada fotograma antes de recibir el siguiente
        av_opt_set(c->priv_data, "rc_mode", vaapi ? "CBR" : "cbr", 0);
        av_opt_set(c->priv_data, "tune", "ull", 0);
        av_opt_set(c->priv_data, "usage", "stream", 0);
        if ((*error = use_gpu(c, vaapi ? AV_HWDEVICE_TYPE_VAAPI : AV_HWDEVICE_TYPE_VULKAN, device)) < 0) goto fail;
    } else {
        c->gop_size = 1 << 30;
        c->thread_count = 4;  // deja procesador libre para el juego
        av_opt_set(c->priv_data, "preset", "ultrafast", 0);
        av_opt_set(c->priv_data, "tune", "zerolatency", 0);
        av_opt_set(c->priv_data, "profile", strcmp(name, "libx264") ? "constrained_baseline" : "baseline", 0);
        av_opt_set_int(c->priv_data, "forced-idr", 1, 0);
        av_opt_set(c->priv_data, "usage", "realtime", 0);
        av_opt_set_int(c->priv_data, "cpu-used", 10, 0);
        av_opt_set_int(c->priv_data, "lag-in-frames", 0, 0);
    }
    if ((*error = avcodec_open2(c, codec, NULL)) < 0) goto fail;

    if (!nvenc || out_w != (in_w & ~1) || out_h != (in_h & ~1)) {
        *error = AVERROR(ENOMEM);
        e->sws = converter(in_w, in_h, out_w, out_h, input);
        e->frame = av_frame_alloc();
        if (!e->sws || !e->frame) goto fail;
        if (!nvenc)
            sws_setColorspaceDetails(e->sws, sws_getCoefficients(SWS_CS_DEFAULT), 1, sws_getCoefficients(SWS_CS_ITU709), 0, 0, 1 << 16, 1 << 16);
        e->frame->format = input;
        e->frame->width = out_w;
        e->frame->height = out_h;
        if ((*error = av_frame_get_buffer(e->frame, 0)) < 0) goto fail;
    }
    *error = 0;
    return e;
fail:
    jj_enc_close(e);
    return NULL;
}

Enc *jj_enc_open(const char *name, int in_w, int in_h, int out_w, int out_h, int fps, int kbps, int *error) {
    if (!strstr(name, "vaapi")) return open_on(name, NULL, in_w, in_h, out_w, out_h, fps, kbps, error);
    // Con más de una tarjeta, no todas saben codificar: se usa la primera que pueda.
    Enc *e = NULL;
    int first = AVERROR(ENODEV);
    for (int n = 128; !e && n < 136; n++) {
        char node[32];
        snprintf(node, sizeof node, "/dev/dri/renderD%d", n);
        FILE *f = fopen(node, "r+");
        if (!f) continue;
        fclose(f);
        e = open_on(name, node, in_w, in_h, out_w, out_h, fps, kbps, error);
        if (!e && first == AVERROR(ENODEV)) first = *error;
    }
    if (!e) *error = first;
    return e;
}

void jj_enc_rate(Enc *e, int kbps) { set_rate(e->ctx, e->fps, kbps); }

// Los datos de salida son válidos hasta la siguiente llamada.
int jj_enc_encode(Enc *e, const uint8_t *data, int stride, int want_key, const uint8_t **out, int *out_len, int *is_key) {
    int r;
    AVFrame *f = e->frame;
    *out_len = 0;
    AVFrame *in = e->direct;
    av_frame_unref(in);
    in->format = AV_PIX_FMT_BGR0;
    in->width = e->sws ? e->in_w : e->ctx->width;
    in->height = e->sws ? e->in_h : e->ctx->height;
    in->data[0] = (uint8_t *)data;
    in->linesize[0] = stride;
    // Con un búfer prestado, libavcodec no hace su propia copia: la imagen se lee dentro de esta llamada.
    in->buf[0] = av_buffer_create((uint8_t *)data, (size_t)stride * e->in_h, no_free, NULL, AV_BUFFER_FLAG_READONLY);
    if (!in->buf[0]) return AVERROR(ENOMEM);
    if (e->sws) {
        r = av_frame_make_writable(f);
        if (r >= 0) r = sws_scale_frame(e->sws, f, in);
        av_frame_unref(in);
        if (r < 0) return r;
        if (e->ctx->hw_frames_ctx) {
            av_frame_unref(e->surface);
            if ((r = av_hwframe_get_buffer(e->ctx->hw_frames_ctx, e->surface, 0)) < 0) return r;
            if ((r = av_hwframe_transfer_data(e->surface, f, 0)) < 0) return r;
            f = e->surface;
        }
        f->color_range = e->ctx->color_range;
        f->colorspace = e->ctx->colorspace;
    } else {
        f = in;
    }
    f->pts = e->pts++;
    f->pict_type = want_key ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
    av_packet_unref(e->pkt);
    r = avcodec_send_frame(e->ctx, f);
    if (!e->sws) av_frame_unref(f);
    if (r < 0) return r;
    r = avcodec_receive_packet(e->ctx, e->pkt);
    if (r == AVERROR(EAGAIN)) return 0;
    if (r < 0) return r;
    *out = e->pkt->data;
    *out_len = e->pkt->size;
    *is_key = !!(e->pkt->flags & AV_PKT_FLAG_KEY);
    return 0;
}

void jj_strerror(int code, char *buf, int len) { av_strerror(code, buf, len); }
void jj_quiet(int quiet) { av_log_set_level(quiet ? AV_LOG_QUIET : AV_LOG_ERROR); }
