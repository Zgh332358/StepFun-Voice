/**
 * StepVoice Tier 3 ESP32-S3 Hardware Companion Client Contract
 *
 * Compatible with ESP-IDF 5.5+ boards used in `openai/openai-live-esp32`:
 * - Waveshare ESP32-S3-Touch-AMOLED-1.8 V2 / 1.75 Round
 * - M5Stack CoreS3 LITE / StackChan
 * - Sonatino 3.1.x headless audio board
 *
 * Protocol over StepVoice LAN Companion Gateway (`/voice companion on`):
 * 1) Pair once: POST http://<LAN_IP>:<PORT>/pair/claim  {"code":"123456"}
 *    -> returns {"ok":true,"token":"<64-hex>","esp32WsUrl":"/esp32/ws?token=<64-hex>"}
 * 2) Connect WebSocket: ws://<LAN_IP>:<PORT>/esp32/ws?token=<token>
 * 3) Binary WS frames (both directions): raw 24 kHz, signed 16-bit mono PCM (pcm_s16le), 20ms (960 B) frames.
 * 4) Text WS frames: compact JSON events:
 *    - Server -> ESP32: {"type":"caption","generation":1,"id":4,"role":"assistant","text":"..."} (<=255 UTF-8 bytes)
 *    - Server -> ESP32: {"type":"audio.clear","reason":"barge_in"} -> flush I2S speaker DMA ring buffer immediately
 *    - ESP32 -> Server: {"type":"ptt.start"} / {"type":"ptt.end"} / {"type":"audio.barge_in","playedMs":320}
 */

#ifndef STEPVOICE_ESP32_CLIENT_H
#define STEPVOICE_ESP32_CLIENT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define STEPVOICE_SAMPLE_RATE_HZ 24000
#define STEPVOICE_FRAME_SAMPLES 480
#define STEPVOICE_FRAME_BYTES (STEPVOICE_FRAME_SAMPLES * 2)
#define STEPVOICE_CAPTION_MAX_BYTES 255

typedef enum {
    STEPVOICE_ROLE_USER = 0,
    STEPVOICE_ROLE_ASSISTANT = 1,
    STEPVOICE_ROLE_SYSTEM = 2
} stepvoice_caption_role_t;

typedef struct {
    uint32_t generation;
    uint32_t id;
    stepvoice_caption_role_t role;
    char text[STEPVOICE_CAPTION_MAX_BYTES + 1];
} stepvoice_caption_t;

typedef struct {
    const char *host;          /**< LAN IPv4 shown by `/voice companion on` */
    uint16_t port;             /**< Ephemeral companion gateway port */
    const char *device_token;  /**< 64-char hex token returned by POST /pair/claim */
    void (*on_pcm_playout)(const int16_t *samples, size_t sample_count, void *user_ctx);
    void (*on_audio_clear)(void *user_ctx);
    void (*on_caption)(const stepvoice_caption_t *caption, void *user_ctx);
    void *user_ctx;
} stepvoice_esp32_config_t;

#ifdef __cplusplus
}
#endif

#endif /* STEPVOICE_ESP32_CLIENT_H */
