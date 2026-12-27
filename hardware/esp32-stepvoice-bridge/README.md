# StepVoice Tier 3 ESP32-S3 Hardware Companion Bridge

Connect low-cost ESP32-S3 voice boards (Waveshare AMOLED 1.8 V2, M5Stack CoreS3 / StackChan, Sonatino) directly to your local **Step Code** session over LAN — keeping all OpenAI / StepFun API keys safely on your computer while turning the desk board into a wireless voice remote for Step Code!

## Pairing Flow

1. Inside Step Code, start StepVoice and opt into LAN pairing:
   ```text
   /voice
   /voice companion on
   ```
2. Step Code displays a one-time 6-digit pairing code (valid for 5 minutes) and the LAN endpoint:
   ```text
   POST http://<LAN_IP>:<PORT>/pair/claim  {"code":"123456"}
   ```
3. The device receives a 256-bit `token` and opens a persistent WebSocket to:
   ```text
   ws://<LAN_IP>:<PORT>/esp32/ws?token=<token>
   ```
4. Stream raw **24 kHz mono signed 16-bit PCM** as **binary WebSocket frames** (zero base64 overhead on PSRAM).
5. Receive:
   - Binary WebSocket frames: 24 kHz PCM16 speech directly into your I2S playout buffer;
   - Text JSON `{"type":"audio.clear","reason":"barge_in"}` to flush DMA immediately on interruption;
   - Text JSON `{"type":"caption","generation":1,"id":N,"role":"assistant","text":"..."}` strictly bounded to **255 UTF-8 bytes** for LVGL / AMOLED caption rendering (aligned with `openai/openai-live-esp32`'s `live_transcript.h`).

See [`stepvoice_client.h`](./stepvoice_client.h) for the C struct & callback contract.
