#pragma once

#if __has_include("SafeZoneDeviceSecrets.h")
#include "SafeZoneDeviceSecrets.h"
#else
#define SAFEZONE_FIREBASE_EMAIL ""
#define SAFEZONE_FIREBASE_PASSWORD ""
#endif

namespace {
const char FIREBASE_DATABASE[] = "https://safezone-e2f6b-default-rtdb.firebaseio.com";
const char FIREBASE_SIGN_IN[] =
    "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword"
    "?key=AIzaSyDxXylU0VonN4GlZ_mkGBoArnO8zLvFmrk";
constexpr unsigned long FIREBASE_RETRY_MS = 15000UL;
constexpr unsigned long FIREBASE_LIMITS_MS = 30000UL;

String firebaseToken;
String firebaseRoom;
unsigned long firebaseLoginMs = 0;
unsigned long firebaseTokenLifetimeMs = 0;
unsigned long firebaseRoomAttemptMs = 0;
unsigned long firebaseLimitsAttemptMs = 0;
unsigned long firebaseMistAttemptMs = 0;

bool firebaseEnabled() {
  return SAFEZONE_FIREBASE_EMAIL[0] != '\0' && SAFEZONE_FIREBASE_PASSWORD[0] != '\0';
}

bool firebaseRequest(const String &url, const char *method, const String &body,
                     JsonDocument *response, uint16_t filterStatus = 0) {
  BearSSL::WiFiClientSecure client;
  configureTls(client);
  client.setTimeout(4000);
  HTTPClient http;
  http.setTimeout(4000);
  if (!http.begin(client, url)) return false;
  if (body.length()) http.addHeader("Content-Type", "application/json");
  const int status = http.sendRequest(method, body);
  if (filterStatus && status == filterStatus) firebaseToken = "";
  bool ok = status == HTTP_CODE_OK || status == HTTP_CODE_NO_CONTENT;
  if (ok && response) ok = !deserializeJson(*response, http.getString());
  http.end();
  serviceHumidifier(millis());
  return ok;
}

void signInToFirebase(unsigned long now) {
  firebaseLoginMs = now;
  JsonDocument credentials;
  credentials["email"] = SAFEZONE_FIREBASE_EMAIL;
  credentials["password"] = SAFEZONE_FIREBASE_PASSWORD;
  credentials["returnSecureToken"] = true;
  String body;
  serializeJson(credentials, body);
  JsonDocument response;
  if (!firebaseRequest(FIREBASE_SIGN_IN, "POST", body, &response)) return;
  const char *token = response["idToken"] | "";
  const char *expiresIn = response["expiresIn"] | "0";
  const unsigned long seconds = strtoul(expiresIn, nullptr, 10);
  if (!token[0] || seconds <= 60) return;
  firebaseToken = token;
  firebaseTokenLifetimeMs = (min(seconds, 3600UL) - 60) * 1000UL;
}

String firebaseUrl(const String &path) {
  return String(FIREBASE_DATABASE) + path + ".json?auth=" + firebaseToken;
}

void findFirebaseRoom(unsigned long now) {
  firebaseRoomAttemptMs = now;
  JsonDocument data;
  if (!firebaseRequest(firebaseUrl("/device_auth/room101_id"), "GET", "", &data, 401)) return;
  const char *id = data.as<const char *>();
  if (!id || !id[0] || strspn(id, "0123456789") != strlen(id)) return;
  firebaseRoom = id;
}

void uploadFirebaseReading() {
  JsonDocument data;
  if (!isnan(temperatureC) && temperatureC >= -40 && temperatureC <= 100) data["temperature"] = temperatureC;
  if (!isnan(humidityPct) && humidityPct >= 0 && humidityPct <= 100) data["humidity"] = humidityPct;
  if (co2Ppm >= 0 && co2Ppm <= 100000) data["co2_ppm"] = co2Ppm;
  if (mq135Raw >= 0 && mq135Raw <= 65535) data["mq135_raw"] = mq135Raw;
  if (!data.size()) return;

  data["room_id"] = firebaseRoom.toInt();
  data["observed_ms"] = static_cast<uint64_t>(time(nullptr)) * 1000ULL;
  if (humidifierOutputOk && humidifierSession[0] && lastHumidifierContact) {
    data["humidifier_session"] = humidifierSession;
    data["humidifier_on"] = humidifierDemand;
  }
  String body;
  serializeJson(data, body);
  firebaseRequest(firebaseUrl("/core/hardware_latest/" + firebaseRoom) + "&print=silent",
                  "PUT", body, nullptr);
}

void pollFirebaseHumidifier() {
  ensureHumidifierSession();
  JsonDocument command;
  const bool received = firebaseRequest(firebaseUrl("/core/humidifier_commands/" + firebaseRoom),
                                        "GET", "", &command, 401);
  firebaseMistAttemptMs = millis();
  if (!received) return;
  const char *session = command["session"] | "";
  applyHumidifierCommand((command["on"] == true) && !strcmp(session, humidifierSession));
}

void serviceFirebase(unsigned long now) {
  if (WiFi.status() != WL_CONNECTED || time(nullptr) < 1700000000) return;
  if (firebaseToken.length() && now - firebaseLoginMs >= firebaseTokenLifetimeMs) firebaseToken = "";
  if (!firebaseToken.length()) {
    if (!firebaseLoginMs || now - firebaseLoginMs >= FIREBASE_RETRY_MS) signInToFirebase(now);
    return;
  }
  if (!firebaseRoom.length()) {
    if (!firebaseRoomAttemptMs || now - firebaseRoomAttemptMs >= FIREBASE_RETRY_MS) findFirebaseRoom(now);
    return;
  }
  if (HUMIDIFIER_PCF_PIN >= 0 && (!firebaseMistAttemptMs || now - firebaseMistAttemptMs >= HUMIDIFIER_POLL_MS)) {
    pollFirebaseHumidifier();
    return;
  }
  if (!firebaseLimitsAttemptMs || now - firebaseLimitsAttemptMs >= FIREBASE_LIMITS_MS) {
    firebaseLimitsAttemptMs = now;
    JsonDocument thresholds;
    if (firebaseRequest(firebaseUrl("/core/thresholds"), "GET", "", &thresholds, 401)) {
      applyOnlineLimits(thresholds.as<JsonVariantConst>(), "warn_value", "limit_value");
    }
    return;
  }
  if (now - lastUploadMs >= UPLOAD_INTERVAL_MS) {
    lastUploadMs = now;
    uploadFirebaseReading();
  }
}
}
