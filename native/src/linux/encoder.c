// Codificador H.264 de baja latencia sobre libavcodec: NVENC si hay GPU NVIDIA; si no, x264 u OpenH264 en el procesador.
// Entra una imagen BGRx y sale un fotograma completo en formato Annex B, sin cola de espera.
#include <errno.h>
#include <libavcodec/avcodec.h>
#include <libavutil/imgutils.h>
#include <libavutil/opt.h>
#include <libswscale/swscale.h>
#include <stdint.h>
#include <string.h>

typedef struct {
    AVCodecContext *ctx;
    AVFrame *frame;   // imagen convertida (solo si hace falta escalar o convertir)
    AVFrame *direct;  // apunta a la imagen de entrada, sin copiarla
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
    avcodec_free_context(&e->ctx);
    av_frame_free(&e->frame);
    av_frame_free(&e->direct);
    av_packet_free(&e->pkt);
    sws_freeContext(e->sws);
    av_free(e);
}

Enc *jj_enc_open(const char *name, int in_w, int in_h, int out_w, int out_h, int fps, int kbps, int *error) {
    *error = AVERROR(ENOMEM);
    const AVCodec *codec = avcodec_find_encoder_by_name(name);
    if (!codec) {
        *error = AVERROR_ENCODER_NOT_FOUND;
        return NULL;
    }
    int nvenc = strstr(name, "nvenc") != NULL;
    Enc *e = av_mallocz(sizeof *e);
    if (!e) return NULL;
    e->in_w = in_w;
    e->in_h = in_h;
    e->fps = fps;
    e->ctx = avcodec_alloc_context3(codec);
    e->pkt = av_packet_alloc();
    e->direct = av_frame_alloc();
    if (!e->ctx || !e->pkt || !e->direct) goto fail;

    AVCodecContext *c = e->ctx;
    c->width = out_w;
    c->height = out_h;
    // NVENC acepta RGB y lo convierte en la GPU; los demás necesitan YUV.
    c->pix_fmt = nvenc ? AV_PIX_FMT_BGR0 : AV_PIX_FMT_YUV420P;
    c->time_base = (AVRational){1, fps};
    c->framerate = (AVRational){fps, 1};
    c->max_b_frames = 0;
    c->color_range = AVCOL_RANGE_MPEG;
    set_rate(c, fps, kbps);
    if (nvenc) {
        c->gop_size = -1;  // sin fotogramas clave periódicos: solo cuando alguien los necesita
        av_opt_set(c->priv_data, "preset", "p3", 0);
        av_opt_set(c->priv_data, "tune", "ull", 0);
        av_opt_set(c->priv_data, "rc", "cbr", 0);
        av_opt_set(c->priv_data, "profile", "baseline", 0);
        av_opt_set_int(c->priv_data, "zerolatency", 1, 0);
        av_opt_set_int(c->priv_data, "delay", 0, 0);
        av_opt_set_int(c->priv_data, "forced-idr", 1, 0);
    } else {
        c->gop_size = 1 << 30;
        c->thread_count = 4;  // deja procesador libre para el juego
        c->colorspace = AVCOL_SPC_BT709;
        av_opt_set(c->priv_data, "preset", "ultrafast", 0);
        av_opt_set(c->priv_data, "tune", "zerolatency", 0);
        av_opt_set(c->priv_data, "profile", strcmp(name, "libx264") ? "constrained_baseline" : "baseline", 0);
        av_opt_set_int(c->priv_data, "forced-idr", 1, 0);
    }
    if ((*error = avcodec_open2(c, codec, NULL)) < 0) goto fail;

    if (!nvenc || out_w != (in_w & ~1) || out_h != (in_h & ~1)) {
        *error = AVERROR(ENOMEM);
        e->sws = sws_getContext(in_w, in_h, AV_PIX_FMT_BGR0, out_w, out_h, c->pix_fmt, SWS_BILINEAR, NULL, NULL, NULL);
        e->frame = av_frame_alloc();
        if (!e->sws || !e->frame) goto fail;
        if (!nvenc)
            sws_setColorspaceDetails(e->sws, sws_getCoefficients(SWS_CS_DEFAULT), 1, sws_getCoefficients(SWS_CS_ITU709), 0, 0, 1 << 16, 1 << 16);
        e->frame->format = c->pix_fmt;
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

void jj_enc_rate(Enc *e, int kbps) { set_rate(e->ctx, e->fps, kbps); }

// Los datos de salida son válidos hasta la siguiente llamada.
int jj_enc_encode(Enc *e, const uint8_t *data, int stride, int want_key, const uint8_t **out, int *out_len, int *is_key) {
    int r;
    AVFrame *f = e->frame;
    *out_len = 0;
    if (e->sws) {
        if ((r = av_frame_make_writable(f)) < 0) return r;
        const uint8_t *src[4] = {data};
        const int strides[4] = {stride};
        if ((r = sws_scale(e->sws, src, strides, 0, e->in_h, f->data, f->linesize)) < 0) return r;
    } else {
        f = e->direct;
        av_frame_unref(f);
        f->format = AV_PIX_FMT_BGR0;
        f->width = e->ctx->width;
        f->height = e->ctx->height;
        f->data[0] = (uint8_t *)data;
        f->linesize[0] = stride;
        // Con un búfer prestado, libavcodec no hace su propia copia: NVENC lee la imagen dentro de esta llamada.
        f->buf[0] = av_buffer_create((uint8_t *)data, (size_t)stride * e->in_h, no_free, NULL, AV_BUFFER_FLAG_READONLY);
        if (!f->buf[0]) return AVERROR(ENOMEM);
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
void jj_quiet(void) { av_log_set_level(AV_LOG_ERROR); }
