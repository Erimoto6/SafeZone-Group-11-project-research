/*
  SafeZone Smart Classroom - NodeMCU ESP8266 Firmware v3.0

  Features
  - WiFiManager captive portal for Wi-Fi provisioning
  - Custom portal fields: SMS recipient, air-quality sensor, device ID,
    REST API base URL and device API key
  - Supports MQ-135 (raw ADC only) OR MH-Z19C (CO2 ppm)
  - AM2303 / DHT22 temperature and humidity
  - Local temperature / air-quality fan automation
  - SIM900A SMS notifications (hardware UART)
  - REST JSON upload using ESP8266HTTPClient

  Required Arduino libraries:
  - ESP8266 board package
  - WiFiManager by tzapu
  - DHT sensor library by Adafruit
  - Adafruit Unified Sensor
  - LiquidCrystal_I2C
  - EspSoftwareSerial (normally included with ESP8266 core)

  IMPORTANT HARDWARE ASSUMPTIONS - VERIFY BEFORE POWERING:
  - Fan driver/relay inputs are active-HIGH by default below.
  - SIM900A uses hardware UART: NodeMCU TX(GPIO1) -> SIM900A RX;
    SIM900A TX -> NodeMCU RX(GPIO3). Use correct logic-level interface.
  - MH-Z19C uses SoftwareSerial: sensor TX -> D7, sensor RX <- D4.
  - MQ-135 analog output -> A0. Verify your NodeMCU board's A0 input range.
  - Never power fans, SIM900A or sensors from a GPIO pin.
  - SIM900A needs a separate supply capable of its current bursts.

  API contract expected by this firmware:
  POST <API_BASE_URL>/api/iot/readings
  Header: X-Device-Key: <device_api_key>
  JSON fields: device_id, temperature, humidity, mq135_raw,
  mq135_voltage, co2_ppm, co2_sensor_type, electric_fan, exhaust_fan.

  v3.0: PCF8574 LEDs, NTP UTC+8, CO2 warm-up and critical SMS.
*/

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClient.h>
#include <WiFiClientSecureBearSSL.h>
#include <ArduinoJson.h>
#include "SafeZoneTrust.h"
#include <WiFiManager.h>
#include <EEPROM.h>
#include <DHT.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <SoftwareSerial.h>
#include <time.h>
#define PCF8574_ADDR 0x20
constexpr uint8_t LCD_I2C_ADDR = 0x27;
const unsigned long CO2_WARMUP_MS = 60000UL;
unsigned long sensorStartMs;
bool co2Ready = false, ledOk = false, criticalLatched = false;
String criticalPending;

// ------------------------- PIN CONFIGURATION -------------------------
#define DHT_PIN       D6
#define DHT_TYPE      DHT22       // AM2303 is normally DHT22-compatible
#define MQ135_PIN     A0
#define LCD_SDA       D2
#define LCD_SCL       D1
#define ELECTRIC_FAN  D5
#define ELECTRIC_FAN_2 D8 // GPIO15: must stay LOW at boot; active-HIGH driver only
const unsigned long FAN2_OFF_MS = 30000UL;
const unsigned long FAN2_ON_MS = 180000UL;
bool fan2State = false;
bool fan2CycleActive = false;
unsigned long fan2PhaseStart = 0;
#define EXHAUST_FAN   D0

// MH-Z19C SoftwareSerial: RX, TX from NodeMCU perspective
#define MHZ19_RX_PIN  D7          // NodeMCU receives from MH-Z19C TX
#define MHZ19_TX_PIN  D4          // NodeMCU transmits to MH-Z19C RX
#define CONFIG_BUTTON D3          // Hold FLASH button after boot for setup portal

// SIM900A uses Serial (GPIO1 TX / GPIO3 RX).

// ------------------------- USER-ADJUSTABLE SETTINGS ------------------
#define FAN_ON_LEVEL   LOW       // Change to LOW for active-LOW relay modules
#define FAN_OFF_LEVEL  HIGH

#define EXHAUST_ON_LEVEL HIGH
#define EXHAUST_OFF_LEVEL LOW

const float TEMP_ON = 30.5;
const float TEMP_OFF = 29.5;
const float TEMP_HIGH = 33.0;
const unsigned long EXHAUST_DELAY_MS = 5UL * 60UL * 1000UL;

// MQ-135 thresholds are raw ADC test values, NOT ppm. Calibrate your module.
const int MQ135_RAW_ON = 600;
const int MQ135_RAW_OFF = 550;
// NodeMCU development boards commonly scale A0 to 0-3.3V, but verify yours.
const float A0_FULL_SCALE_VOLTS = 3.30;

// MH-Z19C hysteresis thresholds (actual CO2 ppm).
const int CO2_PPM_ON = 1000;
const int CO2_PPM_OFF = 800;

const unsigned long DHT_INTERVAL_MS = 2500;
const unsigned long AIR_INTERVAL_MS = 5000;
const unsigned long LCD_INTERVAL_MS = 1000;
const unsigned long UPLOAD_INTERVAL_MS = 10000;
const unsigned long WIFI_RETRY_INTERVAL_MS = 15000;

// ------------------------- OBJECTS -----------------------------------
DHT dht(DHT_PIN, DHT_TYPE);
LiquidCrystal_I2C lcd(LCD_I2C_ADDR, 20, 4);
SoftwareSerial mhzSerial(MHZ19_RX_PIN, MHZ19_TX_PIN); // RX, TX
WiFiManager wifiManager;

// ------------------------- PERSISTED CONFIG --------------------------
struct DeviceConfig {
  char smsPhone[24];
  char sensorType[12];       // "MQ135" or "MH-Z19C"
  char deviceId[40];
  char apiBaseUrl[100];      // e.g. http://192.168.1.20:3000
  char deviceApiKey[80];
  uint32_t marker;
};

DeviceConfig cfg;
const uint32_t CONFIG_MARKER = 0x5AFE2026;

char smsPhoneParam[24] = "+63XXXXXXXXXX";
char sensorTypeParam[12] = "MQ135";
char deviceIdParam[40] = "SZ-ROOM101";
char apiBaseParam[100] = "https://safezone-group-11-project-research.onrender.com";
char apiKeyParam[80] = "";

// Global parameter objects remain valid if the setup portal is reopened.
WiFiManagerParameter pSms("sms", "SMS recipient (+639...)", smsPhoneParam, 23);
WiFiManagerParameter pSensor("sensor", "Air sensor: MQ135 or MH-Z19C", sensorTypeParam, 11);
WiFiManagerParameter pDevice("device", "Device ID", deviceIdParam, 39);
WiFiManagerParameter pApi("api", "REST API base URL", apiBaseParam, 99);
WiFiManagerParameter pKey("key", "Device API key", apiKeyParam, 79);

// ------------------------- LIVE VALUES ------------------------------
float temperatureC = NAN;
float humidityPct = NAN;
int mq135Raw = -1;
float mq135Voltage = NAN;
int co2Ppm = -1;

bool electricFanState = false;
bool exhaustFanState = false;
bool temperatureExhaustDemand = false;
bool airQualityDemand = false;
bool temperatureTimerRunning = false;
unsigned long temperatureStartMs = 0;

unsigned long lastDhtMs = 0;
unsigned long lastAirMs = 0;
unsigned long lastLcdMs = 0;
unsigned long lastUploadMs = 0;
unsigned long lastWifiRetryMs = 0;
unsigned long configButtonDownMs = 0;
bool configPortalTriggered = false;

// SMS state machine avoids long delay() calls while sending.
enum SmsState { SMS_IDLE, SMS_WAIT_TEXT_MODE, SMS_WAIT_PROMPT, SMS_WAIT_RESULT };
SmsState smsState = SMS_IDLE;
unsigned long smsStateMs = 0;
String smsPendingText;

// ------------------------- UTILITY -----------------------------------
void lcdLine(uint8_t row, String value) {
  if (value.length() > 20) value = value.substring(0, 20);
  lcd.setCursor(0, row);
  lcd.print(value);
  for (uint8_t i = value.length(); i < 20; i++) lcd.print(' ');
}

bool useMq135() {
  return String(cfg.sensorType).equalsIgnoreCase("MQ135");
}

void loadConfig() {
  EEPROM.begin(sizeof(DeviceConfig));
  EEPROM.get(0, cfg);
  if (cfg.marker != CONFIG_MARKER) {
    memset(&cfg, 0, sizeof(cfg));
    strlcpy(cfg.smsPhone, "+63XXXXXXXXXX", sizeof(cfg.smsPhone));
    strlcpy(cfg.sensorType, "MQ135", sizeof(cfg.sensorType));
    strlcpy(cfg.deviceId, "SZ-ROOM101", sizeof(cfg.deviceId));
    strlcpy(cfg.apiBaseUrl, "https://safezone-group-11-project-research.onrender.com", sizeof(cfg.apiBaseUrl));
    cfg.deviceApiKey[0] = '\0';
    cfg.marker = CONFIG_MARKER;
    EEPROM.put(0, cfg);
    EEPROM.commit();
  }
}

void saveConfigFromPortal() {
  strlcpy(cfg.smsPhone, smsPhoneParam, sizeof(cfg.smsPhone));
  if (String(sensorTypeParam).equalsIgnoreCase("MH-Z19C"))
    strlcpy(cfg.sensorType, "MH-Z19C", sizeof(cfg.sensorType));
  else
    strlcpy(cfg.sensorType, "MQ135", sizeof(cfg.sensorType));
  strlcpy(cfg.deviceId, deviceIdParam, sizeof(cfg.deviceId));
  strlcpy(cfg.apiBaseUrl, apiBaseParam, sizeof(cfg.apiBaseUrl));
  if (apiKeyParam[0]) strlcpy(cfg.deviceApiKey, apiKeyParam, sizeof(cfg.deviceApiKey));
  cfg.marker = CONFIG_MARKER;
  EEPROM.put(0, cfg);
  EEPROM.commit();
}

void startWifiProvisioning(bool forcePortal) {
  strlcpy(smsPhoneParam, cfg.smsPhone, sizeof(smsPhoneParam));
  strlcpy(sensorTypeParam, cfg.sensorType, sizeof(sensorTypeParam));
  strlcpy(deviceIdParam, cfg.deviceId, sizeof(deviceIdParam));
  strlcpy(apiBaseParam, cfg.apiBaseUrl, sizeof(apiBaseParam));
  apiKeyParam[0] = '\0';
  pSms.setValue(smsPhoneParam, 23);
  pSensor.setValue(sensorTypeParam, 11);
  pDevice.setValue(deviceIdParam, 39);
  pApi.setValue(apiBaseParam, 99);
  pKey.setValue(apiKeyParam, 79);

  wifiManager.setTitle("SafeZone Setup");
  wifiManager.setConfigPortalTimeout(300);
  wifiManager.setConnectTimeout(30);
  wifiManager.setBreakAfterConfig(true);

  // Wi-FiManager's captive portal includes these custom SafeZone fields.
  // The stock library renders a single form; it does not create native tabs.
  bool connected;
  if (forcePortal) connected = wifiManager.startConfigPortal("SafeZone-NodeMCU-Setup");
  else connected = wifiManager.autoConnect("SafeZone-NodeMCU-Setup");

  strlcpy(smsPhoneParam, pSms.getValue(), sizeof(smsPhoneParam));
  strlcpy(sensorTypeParam, pSensor.getValue(), sizeof(sensorTypeParam));
  strlcpy(deviceIdParam, pDevice.getValue(), sizeof(deviceIdParam));
  strlcpy(apiBaseParam, pApi.getValue(), sizeof(apiBaseParam));
  strlcpy(apiKeyParam, pKey.getValue(), sizeof(apiKeyParam));
  saveConfigFromPortal();

  #ifdef SAFEZONE_SERIAL_DEBUG
  if (connected) Serial.println(F("Wi-Fi configured; connected."));
  else Serial.println(F("Provisioning portal ended or timed out."));
  #endif
}

void connectWiFi() {
  WiFi.mode(WIFI_STA);
  wifiManager.addParameter(&pSms);
  wifiManager.addParameter(&pSensor);
  wifiManager.addParameter(&pDevice);
  wifiManager.addParameter(&pApi);
  wifiManager.addParameter(&pKey);
  startWifiProvisioning(false);
}

// ------------------------- MH-Z19C UART ------------------------------
uint8_t mhzChecksum(const uint8_t *packet) {
  uint8_t sum = 0;
  for (int i = 1; i < 8; i++) sum += packet[i];
  return 0xFF - sum + 1;
}

int readMHZ19C() {
  while (mhzSerial.available()) mhzSerial.read();
  uint8_t command[9] = {0xFF, 0x01, 0x86, 0, 0, 0, 0, 0, 0};
  command[8] = mhzChecksum(command);
  mhzSerial.write(command, 9);

  uint8_t response[9];
  unsigned long start = millis();
  int count = 0;
  while (millis() - start < 300) {
    while (mhzSerial.available() && count < 9) response[count++] = mhzSerial.read();
    if (count == 9) break;
    delay(1);
    yield();
  }
  if (count != 9 || response[0] != 0xFF || response[1] != 0x86) return -1;
  if (mhzChecksum(response) != response[8]) return -1;
  int ppm = response[2] * 256 + response[3];
  if (ppm < 400 || ppm > 5000) return -1;
  return ppm;
}

void readAirSensor() {
  if (useMq135()) {
    long total = 0;
    for (int i = 0; i < 10; i++) {
      total += analogRead(MQ135_PIN);
      delay(2);
      yield();
    }
    mq135Raw = total / 10;
    mq135Voltage = (mq135Raw / 1023.0) * A0_FULL_SCALE_VOLTS;
    co2Ppm = -1; // MQ-135 does NOT provide dependable direct CO2 ppm.
  } else {
    if (millis() - sensorStartMs >= CO2_WARMUP_MS) co2Ready = true;
    co2Ppm = co2Ready ? readMHZ19C() : -1;
    mq135Raw = -1;
    mq135Voltage = NAN;
  }
}

// ------------------------- SMS NOTIFICATION --------------------------
void queueSms(const String &message) {
  if (smsState != SMS_IDLE) return; // keep one pending alert at a time
  if (strlen(cfg.smsPhone) < 8 || String(cfg.smsPhone).indexOf('X') >= 0) return;
  smsPendingText = message;
  Serial.println(F("AT+CMGF=1"));
  smsState = SMS_WAIT_TEXT_MODE;
  smsStateMs = millis();
}

void serviceSms() {
  if (smsState == SMS_IDLE) return;
  unsigned long now = millis();
  if (smsState == SMS_WAIT_TEXT_MODE && now - smsStateMs >= 300) {
    Serial.print(F("AT+CMGS=\""));
    Serial.print(cfg.smsPhone);
    Serial.println(F("\""));
    smsState = SMS_WAIT_PROMPT;
    smsStateMs = now;
  } else if (smsState == SMS_WAIT_PROMPT && now - smsStateMs >= 1200) {
    Serial.print(smsPendingText);
    Serial.write(26); // Ctrl+Z
    smsState = SMS_WAIT_RESULT;
    smsStateMs = now;
  } else if (smsState == SMS_WAIT_RESULT && now - smsStateMs >= 5500) {
    smsState = SMS_IDLE;
    smsPendingText = "";
  }
}

// ------------------------- LOCAL AUTOMATION --------------------------
void processTemperature() {
  if (isnan(temperatureC)) return;
  if (temperatureC <= TEMP_OFF) {
    temperatureExhaustDemand = false;
    temperatureTimerRunning = false;
  } else if (temperatureC >= TEMP_HIGH) {
    temperatureExhaustDemand = true;
    temperatureTimerRunning = false;
  } else if (temperatureC >= TEMP_ON) {
    if (!temperatureTimerRunning) {
      temperatureTimerRunning = true;
      temperatureStartMs = millis();
    }
    if (millis() - temperatureStartMs >= EXHAUST_DELAY_MS)
      temperatureExhaustDemand = true;
  } else {
    temperatureTimerRunning = false;
  }
}

void processAirQuality() {
  if (useMq135()) {
    if (mq135Raw < 0) return;
    if (mq135Raw >= MQ135_RAW_ON) airQualityDemand = true;
    else if (mq135Raw <= MQ135_RAW_OFF) airQualityDemand = false;
  } else {
    if (co2Ppm < 0) return;
    if (co2Ppm >= CO2_PPM_ON) airQualityDemand = true;
    else if (co2Ppm <= CO2_PPM_OFF) airQualityDemand = false;
  }
}

// Fan 2 shares Fan 1 hysteresis demand; independent nonblocking phase timer.
void updateFan2(bool demand) {
  unsigned long now = millis();
  if (!demand) {
    fan2CycleActive = false;
    fan2State = false;
  } else if (!fan2CycleActive) {
    fan2CycleActive = true;
    fan2State = false;
    fan2PhaseStart = now;
  } else if (now - fan2PhaseStart >= (fan2State ? FAN2_ON_MS : FAN2_OFF_MS)) {
    fan2State = !fan2State;
    fan2PhaseStart = now;
  }
  digitalWrite(ELECTRIC_FAN_2, fan2State ? HIGH : LOW);
}

void applyFanOutputs() {
  bool newElectric = electricFanState;
  if (!isnan(temperatureC)) {
    if (temperatureC >= TEMP_ON) newElectric = true;
    if (temperatureC <= TEMP_OFF) newElectric = false;
  }
  bool newExhaust = temperatureExhaustDemand || airQualityDemand;

  digitalWrite(ELECTRIC_FAN, newElectric ? FAN_ON_LEVEL : FAN_OFF_LEVEL);
  updateFan2(newElectric);
  digitalWrite(EXHAUST_FAN, newExhaust ? EXHAUST_ON_LEVEL : EXHAUST_OFF_LEVEL);

  if (newElectric != electricFanState || newExhaust != exhaustFanState) {
    String msg = "SafeZone fan status: EF=";
    msg += newElectric ? "ON" : "OFF";
    msg += newElectric ? ", EF2=CYCLE" : ", EF2=OFF";
    msg += ", EX=";
    msg += newExhaust ? "ON" : "OFF";
    if (!isnan(temperatureC)) msg += ", Temp=" + String(temperatureC, 1) + "C";
    if (useMq135() && mq135Raw >= 0) msg += ", MQ135=" + String(mq135Raw) + " ADC";
    if (!useMq135() && co2Ppm >= 0) msg += ", CO2=" + String(co2Ppm) + " ppm";
    queueSms(msg);
  }
  electricFanState = newElectric;
  exhaustFanState = newExhaust;
}

// ------------------------- REST API UPLOAD ---------------------------
// Set to the actual spare PCF8574 pin (3 to 7) only for a verified active-LOW
// humidifier relay. -1 keeps the mist output disabled. P0-P2 are the LEDs.
constexpr int HUMIDIFIER_PCF_PIN = -1;
static_assert(HUMIDIFIER_PCF_PIN == -1 || (HUMIDIFIER_PCF_PIN >= 3 && HUMIDIFIER_PCF_PIN <= 7),
              "Use a spare expander pin P3-P7 or leave humidifier disabled.");
constexpr uint8_t HUMIDIFIER_MASK = 1 << (HUMIDIFIER_PCF_PIN < 0 ? 0 : HUMIDIFIER_PCF_PIN);
const unsigned long HUMIDIFIER_POLL_MS = 5000UL;
const unsigned long HUMIDIFIER_FAIL_OFF_MS = 20000UL;
// The paper classifies humidity below 30% RH as low. A separate stop point prevents chatter.
constexpr float MIST_ON_BELOW_RH = 30.0f;
constexpr float MIST_OFF_AT_RH = 35.0f;
static_assert(MIST_ON_BELOW_RH >= 0 && MIST_OFF_AT_RH <= 60 && MIST_ON_BELOW_RH < MIST_OFF_AT_RH,
              "Set ordered mist thresholds within the normal humidity range.");

char humidifierSession[17] = "";
unsigned long lastHumidifierContact = 0;
uint8_t ledBits = 0xFF;
bool humidifierDemand = false;
bool humidifierAutomatic = false;
bool humidifierOutputOk = false;

char ledStatus[13] = "LED missing";

void findLedAddress() {
  uint8_t found = 0;
  for (uint8_t address = 0x20; address <= 0x3F; ++address) {
    if ((address >= 0x28 && address <= 0x37) || address == LCD_I2C_ADDR ||
        address == PCF8574_ADDR) continue;
    Wire.beginTransmission(address);
    if (Wire.endTransmission() != 0) continue;
    if (found) {
      strlcpy(ledStatus, "LED addrs?", sizeof(ledStatus));
      return;
    }
    found = address;
  }
  if (found) snprintf(ledStatus, sizeof(ledStatus), "LED? 0x%02X", found);
}

void writeExpanderOutputs() {
  uint8_t bits = ledBits;
  if (HUMIDIFIER_PCF_PIN >= 0 && humidifierDemand) bits &= ~HUMIDIFIER_MASK;
  Wire.beginTransmission(PCF8574_ADDR);
  Wire.write(bits);
  ledOk = Wire.endTransmission() == 0;
  humidifierOutputOk = HUMIDIFIER_PCF_PIN >= 0 && ledOk;
}

void resetHumidifierSession() {
  lastHumidifierContact = 0;
  humidifierSession[0] = '\0';
  humidifierAutomatic = false;
  humidifierDemand = false;
  writeExpanderOutputs();
}

bool automaticMistDemand() {
  if (!isfinite(humidityPct) || humidityPct < 0 || humidityPct >= MIST_OFF_AT_RH) return false;
  return humidityPct < MIST_ON_BELOW_RH || humidifierDemand;
}

void serviceHumidifier(unsigned long now) {
  if (HUMIDIFIER_PCF_PIN < 0 || !humidifierSession[0]) return;
  if (WiFi.status() != WL_CONNECTED ||
      (lastHumidifierContact && now - lastHumidifierContact >= HUMIDIFIER_FAIL_OFF_MS)) {
    resetHumidifierSession();
  } else if (humidifierAutomatic && lastHumidifierContact) {
    const bool demand = automaticMistDemand();
    if (demand != humidifierDemand) {
      humidifierDemand = demand;
      writeExpanderOutputs();
    }
  }
}

const char ONLINE_BASE[] = "https://safezone-group-11-project-research.onrender.com";
struct Limits { float warn; float limit; };
enum MetricIndex { TEMP_INDEX, HUM_INDEX, CO2_INDEX, METRIC_COUNT };
constexpr Limits DEFAULT_CO2_LIMITS{1000, 1200};
Limits onlineLimits[METRIC_COUNT];
bool hasOnlineLimits = false;
unsigned long lastSettingsAttempt = 0;

String apiBaseUrl() {
  String base(cfg.apiBaseUrl);
  while (base.endsWith("/")) base.remove(base.length() - 1);
  return base;
}

void configureTls(BearSSL::WiFiClientSecure &client) {
  static BearSSL::X509List roots(SAFEZONE_TRUST_ROOTS);
  client.setTrustAnchors(&roots);
}

bool ensureHumidifierSession() {
  if (HUMIDIFIER_PCF_PIN < 0) return false;
  if (!humidifierSession[0]) {
    snprintf(humidifierSession, sizeof(humidifierSession), "%08lx%08lx",
             (unsigned long)ESP.random(), (unsigned long)ESP.random());
  }
  return true;
}

void applyHumidifierCommand(bool on, bool automatic) {
  // A response arriving after a local disconnect timeout cannot revive an old command.
  serviceHumidifier(millis());
  if (!humidifierSession[0]) return;
  lastHumidifierContact = millis();
  humidifierAutomatic = automatic;
  humidifierDemand = automatic ? automaticMistDemand() : on;
  writeExpanderOutputs();
}

void applyOnlineLimits(JsonVariantConst thresholds, const char *warnKey, const char *limitKey) {
  const char *metrics[] = { "temp", "hum", "co2" };
  Limits updated[METRIC_COUNT];
  for (int i = 0; i < METRIC_COUNT; i++) {
    auto row = thresholds[metrics[i]];
    if (!row[warnKey].is<float>() || !row[limitKey].is<float>()) return;
    updated[i] = { row[warnKey].as<float>(), row[limitKey].as<float>() };
    if (!(updated[i].warn < updated[i].limit)) return;
  }
  memcpy(onlineLimits, updated, sizeof(onlineLimits));
  hasOnlineLimits = true;
}

#include "SafeZoneFirebase.h"

void refreshOnlineLimits(unsigned long now) {
  if (WiFi.status() != WL_CONNECTED || apiBaseUrl() != ONLINE_BASE ||
      strlen(cfg.deviceApiKey) < 32 || time(nullptr) < 1700000000) return;
  const unsigned long interval = HUMIDIFIER_PCF_PIN >= 0 ? HUMIDIFIER_POLL_MS : 30000UL;
  if (lastSettingsAttempt && now - lastSettingsAttempt < interval) return;
  lastSettingsAttempt = now;
  BearSSL::WiFiClientSecure client;
  configureTls(client);
  HTTPClient http;
  String url = String(ONLINE_BASE) + "/api/iot/config";
  if (ensureHumidifierSession()) {
    url += "?humidifier_session=";
    url += humidifierSession;
  }
  if (!http.begin(client, url)) return;
  http.setTimeout(4000);
  http.addHeader("X-Device-Key", cfg.deviceApiKey);
  if (http.GET() == HTTP_CODE_OK) {
    JsonDocument json;
    if (!deserializeJson(json, http.getString())) {
      if (HUMIDIFIER_PCF_PIN >= 0 && json["humidifier_on"].is<bool>()) {
        applyHumidifierCommand(json["humidifier_on"].as<bool>(), json["humidifier_mode"] == "auto");
      }
      applyOnlineLimits(json["thresholds"], "warn", "limit");
    }
  }
  http.end();
}

void uploadReading() {
  if (WiFi.status() != WL_CONNECTED) return;
  if (strlen(cfg.apiBaseUrl) < 8) return;

  const String base = apiBaseUrl();
  const bool online = base == ONLINE_BASE;
  const time_t seconds = time(nullptr);
  if (online && (seconds < 1700000000 || strlen(cfg.deviceApiKey) < 32)) return;
  // Only send credentials over HTTPS to the configured online SafeZone host.
  if (!online && !base.startsWith("http://")) return;

  WiFiClient localClient;
  BearSSL::WiFiClientSecure secureClient;
  HTTPClient http;
  const String url = base + "/api/iot/readings";
  if (online) {
    configureTls(secureClient);
    if (!http.begin(secureClient, url)) return;
  } else if (!http.begin(localClient, url)) return;
  http.setTimeout(online ? 6000 : 2500);
  http.addHeader("Content-Type", "application/json");
  if (strlen(cfg.deviceApiKey) > 0) http.addHeader("X-Device-Key", cfg.deviceApiKey);

  String body = "{";
  if (online) {
    char timestamp[24];
    snprintf(timestamp, sizeof(timestamp), "%llu", (unsigned long long)seconds * 1000ULL);
    body += "\"observed_ms\":" + String(timestamp) + ",";
    if (humidifierOutputOk && humidifierSession[0] && lastHumidifierContact) {
      body += "\"humidifier_session\":\"" + String(humidifierSession) + "\",";
      body += "\"humidifier_on\":" + String(humidifierDemand ? "true" : "false") + ",";
      body += "\"humidifier_mode\":\"" + String(humidifierAutomatic ? "auto" : "manual") + "\",";
    }
  }
  body += "\"device_id\":\"" + String(cfg.deviceId) + "\",";
  body += "\"temperature\":" + (isnan(temperatureC) ? String("null") : String(temperatureC, 2)) + ",";
  body += "\"humidity\":" + (isnan(humidityPct) ? String("null") : String(humidityPct, 2)) + ",";
  body += "\"mq135_raw\":" + (mq135Raw < 0 ? String("null") : String(mq135Raw)) + ",";
  body += "\"mq135_voltage\":" + (isnan(mq135Voltage) ? String("null") : String(mq135Voltage, 3)) + ",";
  body += "\"co2_ppm\":" + (co2Ppm < 0 ? String("null") : String(co2Ppm)) + ",";
  body += "\"co2_sensor_type\":\"" + String(cfg.sensorType) + "\",";
  body += "\"electric_fan\":" + String(electricFanState ? "true" : "false") + ",";
  body += "\"exhaust_fan\":" + String(exhaustFanState ? "true" : "false");
  body += "}";

  int status = http.POST(body);
  #ifdef SAFEZONE_SERIAL_DEBUG
  Serial.print(F("Reading upload HTTP status: "));
  Serial.println(status);
  #endif
  http.end();
}

// ------------------------- LCD ---------------------------------------
int readingSeverity(float value, float warn, float limit) {
  if (value >= limit) return 2;
  if (value >= warn) return 1;
  return 0;
}

int co2Severity() {
  if (useMq135() || !co2Ready || co2Ppm < 400 || co2Ppm > 5000) return -1;
  const Limits &limits = hasOnlineLimits ? onlineLimits[CO2_INDEX] : DEFAULT_CO2_LIMITS;
  return readingSeverity(co2Ppm, limits.warn, limits.limit);
}

const char* indicatorLabel = "";

const char* co2Status(int severity) {
  if (useMq135()) return "";
  if (!co2Ready) return "WARMUP";
  if (severity < 0) return "ERROR";
  const char* labels[] = { "GOOD", "WARNING", "CRITICAL" };
  return labels[severity];
}

void updateStatusIndicators() {
  const int co2Level = co2Severity();
  if (co2Level == 2 && !criticalLatched) {
    criticalLatched = true;
    criticalPending = "SafeZone CRITICAL CO2: " + String(co2Ppm) + " ppm. Ventilation required.";
  } else if (co2Level == 0) {
    criticalLatched = false;
  }

  int worst = co2Level;
  indicatorLabel = co2Status(co2Level);
  if (hasOnlineLimits) {
    const float readings[] = { temperatureC, humidityPct };
    const char* labels[][3] = {
      { "TEMP WARN", "TEMP LIMIT" },
      { "HUM WARN", "HUM LIMIT" }
    };
    for (int i = TEMP_INDEX; i <= HUM_INDEX; i++) {
      if (!isfinite(readings[i])) continue;
      const int severity = readingSeverity(readings[i], onlineLimits[i].warn, onlineLimits[i].limit);
      if (severity > worst) {
        worst = severity;
        if (severity > 0) indicatorLabel = labels[i][severity - 1];
      }
    }
  }
  ledBits = worst < 0 ? 0xFF : byte(0xFF & ~(1 << worst));
  writeExpanderOutputs();
}

void updateLCD() {
  lcdLine(0, firebaseEnabled() ? firebaseStatus : "SmartClassroom");
  time_t now = time(nullptr);
  char stamp[21];
  if (now > 1700000000) {
    struct tm local;
    localtime_r(&now, &local);
    strftime(stamp, sizeof(stamp), "%d/%m/%y %H:%M:%S", &local);
    lcdLine(1, stamp);
  } else lcdLine(1, "Time not synced");
  String t = isnan(temperatureC) ? "--" : String(temperatureC, 1);
  String h = isnan(humidityPct) ? "--" : String(humidityPct, 0);
  lcdLine(2, "Temp:" + t + "C Hum:" + h + "%");
  const String air = useMq135() ? "MQ135:" + String(mq135Raw)
    : "CO2:" + (co2Ppm < 0 ? String("--") : String(co2Ppm));
  lcdLine(3, air + " " + (ledOk ? indicatorLabel : ledStatus));
}

// ------------------------- SETUP / LOOP ------------------------------
void setup() {
  // Set safe output states as early as possible.
  digitalWrite(ELECTRIC_FAN_2, LOW);
  pinMode(ELECTRIC_FAN_2, OUTPUT);
  pinMode(ELECTRIC_FAN, OUTPUT);
  digitalWrite(EXHAUST_FAN, EXHAUST_OFF_LEVEL);
  pinMode(EXHAUST_FAN, OUTPUT);
  pinMode(CONFIG_BUTTON, INPUT_PULLUP);
  digitalWrite(ELECTRIC_FAN, FAN_OFF_LEVEL);
  digitalWrite(EXHAUST_FAN, EXHAUST_OFF_LEVEL);

  Serial.begin(9600); // SIM900A hardware UART; do not use Serial Monitor concurrently
  mhzSerial.begin(9600);
  sensorStartMs = millis();
  Wire.begin(LCD_SDA, LCD_SCL);
  lcd.init();
  writeExpanderOutputs();
  if (!ledOk) findLedAddress();
  lcd.backlight();
  dht.begin();

  lcdLine(0, "SAFEZONE CLASSROOM");
  lcdLine(1, "STARTING SYSTEM...");
  lcdLine(2, "WiFi + SENSOR INIT");
  lcdLine(3, "PLEASE WAIT");

  loadConfig();
  connectWiFi();
  configTime("PHT-8", "pool.ntp.org", "time.nist.gov");
  lastDhtMs = lastAirMs = lastLcdMs = lastUploadMs = millis();
}

void loop() {
  unsigned long now = millis();
  serviceHumidifier(now);

  if (WiFi.status() != WL_CONNECTED && now - lastWifiRetryMs >= WIFI_RETRY_INTERVAL_MS) {
    lastWifiRetryMs = now;
    WiFi.reconnect();
  }

  // Hold the NodeMCU FLASH button (GPIO0 / D3) for 3 seconds AFTER boot
  // to reopen the SafeZone setup portal. Do not hold it while powering on.
  if (digitalRead(CONFIG_BUTTON) == LOW) {
    if (configButtonDownMs == 0) configButtonDownMs = now;
    if (!configPortalTriggered && now - configButtonDownMs >= 3000) {
      configPortalTriggered = true;
      resetHumidifierSession();
      startWifiProvisioning(true);
      hasOnlineLimits = false;
      lastSettingsAttempt = 0;
      co2Ppm = -1;
      mq135Raw = -1;
      airQualityDemand = false;
      criticalLatched = false;
      criticalPending = "";
      configTime("PHT-8", "pool.ntp.org", "time.nist.gov");
    }
  } else {
    configButtonDownMs = 0;
    configPortalTriggered = false;
  }

  if (now - lastDhtMs >= DHT_INTERVAL_MS) {
    lastDhtMs = now;
    float t = dht.readTemperature();
    float h = dht.readHumidity();
    if (!isnan(t) && !isnan(h)) {
      temperatureC = t;
      humidityPct = h;
    } else {
      temperatureC = NAN;
      humidityPct = NAN;
    }
  }

  if (now - lastAirMs >= AIR_INTERVAL_MS) {
    lastAirMs = now;
    readAirSensor();
    updateStatusIndicators();
  }

  processTemperature();
  processAirQuality();
  applyFanOutputs();
  serviceSms();
  if (smsState == SMS_IDLE && criticalPending.length()) {
    queueSms(criticalPending);
    criticalPending = "";
  }

  if (firebaseEnabled()) {
    serviceFirebase(millis());
  } else {
    if (now - lastUploadMs >= UPLOAD_INTERVAL_MS) {
      lastUploadMs = now;
      uploadReading();
    }
    refreshOnlineLimits(millis());
  }

  if (now - lastLcdMs >= LCD_INTERVAL_MS) {
    lastLcdMs = now;
    updateLCD();
  }
  yield();
}
