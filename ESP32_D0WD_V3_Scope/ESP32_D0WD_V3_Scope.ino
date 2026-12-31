#include <Arduino.h>
#include <WiFi.h>
#include <WebSocketsClient.h>
#include <esp_adc/adc_continuous.h>
#include <esp_adc/adc_cali.h>
#include <esp_adc/adc_cali_scheme.h>
#include <soc/soc_caps.h>
#include <esp_err.h>
#include <esp_timer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>

// ================= NETWORK CONFIG =================
const char* WIFI_SSID = "Mahdi";
const char* WIFI_PASSWORD = "mlj14021400";
const char* LAPTOP_IP = "10.52.24.7";
const uint16_t LAPTOP_PORT = 8082; // DIFF: laptop server port
const char* WS_PATH = "/esp32";
const bool USE_STATIC_IP = false;
IPAddress ESP32_IP(192, 168, 1, 50);
IPAddress GATEWAY(192, 168, 1, 1);
IPAddress SUBNET(255, 255, 255, 0);

// ================= HARDWARE CONFIG ================
const adc_channel_t ADC_CHANNEL = ADC_CHANNEL_6; // GPIO34, ADC1
const adc_atten_t ADC_ATTEN = ADC_ATTEN_DB_11;
const uint32_t ADC_SAMPLE_RATE_HZ = 20000;       // Requested DMA rate
const uint32_t TIMEBASE_HZ = ADC_SAMPLE_RATE_HZ;  // Adjust only after measurement
const size_t FRAME_SAMPLES = 512;
const float VOLTAGE_GAIN = 2.0f;                 // Two equal divider resistors
const bool SEND_RAW_ADC = false;                 // Include raw[] if needed
const bool ENABLE_TEST_SIGNAL = true;
const uint8_t PWM_PIN = 25;
const uint32_t TEST_FREQUENCY_HZ = 100;

#if !CONFIG_IDF_TARGET_ESP32
#error "Select ESP32 Dev Module (classic ESP32)."
#endif

// ================= DMA AND QUEUE ==================
constexpr uint32_t DMA_FRAME_BYTES = 512;
constexpr uint32_t DMA_POOL_BYTES = 16384;
constexpr size_t QUEUE_FRAMES = 8;

struct ScopeFrame {
    uint32_t frame;
    uint32_t streamId;
    uint32_t startUs;
    uint32_t dmaOverflows;
    uint32_t queueDrops;
    uint32_t observedRate;
    uint16_t raw[FRAME_SAMPLES];
};

QueueHandle_t frameQueue = nullptr;
WebSocketsClient webSocket;
uint16_t voltageLUT[4096];
volatile uint32_t dmaOverflows = 0;
uint32_t sendFailures = 0;
String packet;

// Called by the ADC driver in interrupt context.
static bool IRAM_ATTR onPoolOverflow(
    adc_continuous_handle_t,
    const adc_continuous_evt_data_t*,
    void*
) {
    dmaOverflows++;
    return false;
}

void setupCalibration() {
    adc_cali_handle_t cal = nullptr;
    adc_cali_line_fitting_config_t cfg = {};
    cfg.unit_id = ADC_UNIT_1;
    cfg.atten = ADC_ATTEN;
    cfg.bitwidth = ADC_BITWIDTH_12;
    cfg.default_vref = 1100;

    ESP_ERROR_CHECK(adc_cali_create_scheme_line_fitting(&cfg, &cal));

    // Precalculate the voltage conversion, outside the capture loop.
    for (int raw = 0; raw < 4096; ++raw) {
        int mv = 0;
        ESP_ERROR_CHECK(adc_cali_raw_to_voltage(cal, raw, &mv));
        if (mv < 0) mv = 0;
        voltageLUT[raw] = (uint16_t)(mv * VOLTAGE_GAIN + 0.5f);
    }

    ESP_ERROR_CHECK(adc_cali_delete_scheme_line_fitting(cal));
    Serial.println("ADC calibration ready");
}

adc_continuous_handle_t startADC() {
    adc_continuous_handle_t handle = nullptr;

    adc_continuous_handle_cfg_t pool = {};
    pool.max_store_buf_size = DMA_POOL_BYTES;
    pool.conv_frame_size = DMA_FRAME_BYTES;
    ESP_ERROR_CHECK(adc_continuous_new_handle(&pool, &handle));

    adc_digi_pattern_config_t pattern = {};
    pattern.unit = ADC_UNIT_1;
    pattern.channel = ADC_CHANNEL;               // GPIO34
    pattern.atten = ADC_ATTEN;
    pattern.bit_width = ADC_BITWIDTH_12;

    adc_continuous_config_t cfg = {};
    cfg.sample_freq_hz = ADC_SAMPLE_RATE_HZ;
    cfg.conv_mode = ADC_CONV_SINGLE_UNIT_1;
    cfg.format = ADC_DIGI_OUTPUT_FORMAT_TYPE1;
    cfg.pattern_num = 1;
    cfg.adc_pattern = &pattern;
    ESP_ERROR_CHECK(adc_continuous_config(handle, &cfg));

    adc_continuous_evt_cbs_t callbacks = {};
    callbacks.on_pool_ovf = onPoolOverflow;
    ESP_ERROR_CHECK(adc_continuous_register_event_callbacks(
        handle, &callbacks, nullptr));

    ESP_ERROR_CHECK(adc_continuous_start(handle));
    return handle;
}

// DMA keeps sampling while the Arduino loop sends older frames.
// A bounded queue prevents a slow network from blocking the ADC task.
void adcTask(void *arg) {
    alignas(4) uint8_t bytes[DMA_FRAME_BYTES];
    ScopeFrame frame = {};
    uint32_t frameNumber = 0;
    uint32_t streamId = 0;
    uint32_t queueDrops = 0;

    for (;;) {
        const uint32_t overflowSnapshot = dmaOverflows;
        const uint64_t rateStartUs = esp_timer_get_time();
        adc_continuous_handle_t handle = startADC();
        const uint32_t streamStartUs = micros();
        const uint32_t epoch = ++streamId;

        size_t used = 0;
        uint64_t totalSamples = 0;
        uint64_t rateWindowStart = rateStartUs;
        uint64_t rateWindowSamples = 0;
        uint32_t observedRate = 0;
        bool invalidData = false;

        Serial.printf("ADC DMA running, stream %lu, target %lu S/s\n",
            (unsigned long)epoch, (unsigned long)ADC_SAMPLE_RATE_HZ);

        while (dmaOverflows == overflowSnapshot && !invalidData) {
            uint32_t bytesRead = 0;
            esp_err_t err = adc_continuous_read(
                handle, bytes, sizeof(bytes), &bytesRead, 50);

            if (err == ESP_ERR_TIMEOUT) continue;

            if (err != ESP_OK) {
                Serial.printf("ADC read: %s\n", esp_err_to_name(err));
                break;
            }

            if (dmaOverflows != overflowSnapshot) break;
            if (bytesRead % SOC_ADC_DIGI_RESULT_BYTES != 0) break;

            for (size_t i = 0; i < bytesRead; i += SOC_ADC_DIGI_RESULT_BYTES) {
                const auto* data =
                    reinterpret_cast<const adc_digi_output_data_t*>(&bytes[i]);
                uint32_t channel = data->type1.channel;
                uint32_t raw = data->type1.data;

                if (channel != ADC_CHANNEL || raw > 4095) {
                    invalidData = true;
                    break;
                }

                frame.raw[used++] = (uint16_t)raw;
                ++totalSamples;

                if (used == FRAME_SAMPLES) {
                    if (dmaOverflows != overflowSnapshot) break;

                    // Observed conversion delivery rate over a ~2 s window.
                    uint64_t now = esp_timer_get_time();
                    uint64_t elapsed = now - rateWindowStart;
                    if (elapsed >= 2000000ULL) {
                        observedRate = (uint32_t)(
                            (totalSamples - rateWindowSamples) * 1000000ULL /
                            elapsed);
                        rateWindowSamples = totalSamples;
                        rateWindowStart = now;
                    }

                    frame.frame = frameNumber++;
                    frame.streamId = epoch;
                    frame.startUs = streamStartUs + (uint32_t)(
                        (totalSamples - FRAME_SAMPLES) * 1000000ULL / TIMEBASE_HZ);
                    frame.dmaOverflows = overflowSnapshot;
                    frame.queueDrops = queueDrops;
                    frame.observedRate = observedRate;

                    if (xQueueSend(frameQueue, &frame, 0) != pdTRUE) {
                        // Drop this complete frame; consecutive frame IDs reveal gaps.
                        ++queueDrops;
                    }
                    used = 0;
                }
            }

            // Do not continue with a partially filled frame after an overflow.
            if (dmaOverflows != overflowSnapshot) break;
        }

        ESP_ERROR_CHECK(adc_continuous_stop(handle));
        ESP_ERROR_CHECK(adc_continuous_deinit(handle));
        Serial.println("Restarting ADC DMA; stream discontinuity");
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}

// ================= WEBSOCKET ======================
void webSocketEvent(WStype_t type, uint8_t *payload, size_t length) {
    if (type == WStype_CONNECTED) {
        Serial.println("WebSocket server connected");
    } else if (type == WStype_DISCONNECTED) {
        Serial.println("WebSocket server disconnected");
    } else if (type == WStype_TEXT) {
        Serial.print("Server: ");
        Serial.write(payload, length);
        Serial.println();
    }
}

void sendFrame(const ScopeFrame& f) {
    // All t[] values are nominal microseconds within the frame.
    // v[] contains input voltage in calibrated millivolts (including divider gain).
    packet = "{\"device\":\"ESP32-SCOPE-01\",\"mode\":\"ADC_DMA\",\"channel\":1";
    packet += ",\"frame\":";              packet += f.frame;
    packet += ",\"stream_id\":";          packet += f.streamId;
    packet += ",\"frame_start_us\":";     packet += f.startUs;
    packet += ",\"sample_count\":";       packet += (unsigned int)FRAME_SAMPLES;
    packet += ",\"sample_rate\":";        packet += TIMEBASE_HZ;
    packet += ",\"sample_rate_target\":"; packet += ADC_SAMPLE_RATE_HZ;
    packet += ",\"observed_sample_rate\":"; packet += f.observedRate;
    packet += ",\"timing\":\"nominal\"";
    packet += ",\"dma_overflows\":";      packet += f.dmaOverflows;
    packet += ",\"queue_drops\":";        packet += f.queueDrops;
    packet += ",\"send_failures\":";      packet += sendFailures;

    packet += ",\"t\":[";
    for (size_t i = 0; i < FRAME_SAMPLES; ++i) {
        if (i) packet += ',';
        packet += (uint32_t)(i * 1000000ULL / TIMEBASE_HZ);
    }

    packet += "],\"v\":[";
    for (size_t i = 0; i < FRAME_SAMPLES; ++i) {
        if (i) packet += ',';
        packet += voltageLUT[f.raw[i]];
    }

    if (SEND_RAW_ADC) {
        packet += "],\"raw\":[";
        for (size_t i = 0; i < FRAME_SAMPLES; ++i) {
            if (i) packet += ',';
            packet += f.raw[i];
        }
    }

    packet += "]}";

    if (!webSocket.sendTXT(packet)) {
        ++sendFailures;
        Serial.println("WebSocket send failed");
    }
}

// ================= SETUP ==========================
void setup() {
    Serial.begin(115200);
    delay(500);

    Serial.print("Chip model: ");
    Serial.println(ESP.getChipModel());
    Serial.print("Chip revision: ");
    Serial.println(ESP.getChipRevision());

    packet.reserve(12000);
    setupCalibration();

    if (ENABLE_TEST_SIGNAL) {
        if (ledcAttach(PWM_PIN, TEST_FREQUENCY_HZ, 10)) {
            ledcWrite(PWM_PIN, 512);
            Serial.println("Test PWM started on GPIO25 (100 Hz)");
        } else {
            Serial.println("PWM initialization failed");
        }
    }

    WiFi.mode(WIFI_STA);
    if (USE_STATIC_IP && !WiFi.config(ESP32_IP, GATEWAY, SUBNET)) {
        Serial.println("Static IP configuration failed");
    }
    WiFi.setAutoReconnect(true);
    WiFi.setSleep(false);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    Serial.println("Connecting to local Wi-Fi");

    webSocket.begin(LAPTOP_IP, LAPTOP_PORT, WS_PATH);
    webSocket.onEvent(webSocketEvent);
    webSocket.setReconnectInterval(3000);

    frameQueue = xQueueCreate(QUEUE_FRAMES, sizeof(ScopeFrame));
    if (!frameQueue) {
        Serial.println("Frame queue allocation failed");
        while (true) delay(1000);
    }

    if (xTaskCreatePinnedToCore(
        adcTask, "ScopeADC", 4096, nullptr, 2, nullptr, 1) != pdPASS) {
        Serial.println("ADC task creation failed");
        while (true) delay(1000);
    }
}

// ================= MAIN LOOP ======================
void loop() {
    static bool wasConnected = false;
    bool wifiConnected = WiFi.status() == WL_CONNECTED;

    if (wifiConnected != wasConnected) {
        wasConnected = wifiConnected;

        if (wifiConnected) {
            Serial.print("ESP32 IP: ");
            Serial.println(WiFi.localIP());
            Serial.printf("Laptop WebSocket: ws://%s:%u%s\n",
                LAPTOP_IP, (unsigned int)LAPTOP_PORT, WS_PATH);
        } else {
            webSocket.disconnect();
            Serial.println("Wi-Fi disconnected");
        }
    }

    if (wifiConnected) webSocket.loop();

    ScopeFrame frame;
    if (xQueueReceive(frameQueue, &frame, 0) == pdTRUE) {
        if (wifiConnected && webSocket.isConnected()) {
            sendFrame(frame);
        }
        // While disconnected, discard frames instead of accumulating stale data.
    }

    delay(1);
}
