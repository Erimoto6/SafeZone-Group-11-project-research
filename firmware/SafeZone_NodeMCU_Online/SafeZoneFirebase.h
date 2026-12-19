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
char firebaseStatus[21] = "FB: Starting";
unsigned long firebaseLoginMs = 0;
unsigned long firebaseTokenLifetimeMs = 0;
unsigned long firebaseRoomAttemptMs = 0;
unsigned long firebaseLimitsAttemptMs = 0;
unsigned long firebaseMistAttemptMs = 0;

bool firebaseEnabled() {
  return SAFEZONE_FIREBASE_EMAIL[0] != '\0' && SAFEZONE_FIREBASE_PASSWORD[0] != '\0';
}

bool firebaseRequest(const char *stage, const String &url, const char *method,
                     const String &body, JsonDocument *response, bool renewOnUnauthorized = false) {
  BearSSL::WiFiClientSecure client;
  configureTls(client);
  client.setTimeout(4000);
  HTTPClient http;
  http.setTimeout(4000);
  if (!http.begin(client, url)) {
    snprintf(firebaseStatus, sizeof(firebaseStatus), "FB: %s URL error", stage);
    return false;
  }
  if (body.length()) http.addHeader("Content-Type", "application/json");
  const int status = http.sendRequest(method, body);
  if (renewOnUnauthorized && status == HTTP_CODE_UNAUTHORIZED) firebaseToken = "";
  bool ok = status == HTTP_CODE_OK || status == HTTP_CODE_NO_CONTENT;
  if (ok && response && deserializeJson(*response, http.getString())) {
    snprintf(firebaseStatus, sizeof(firebaseStatus), "FB: %s bad reply", stage);
    ok = false;
  } else if (status < 0) {
    const int tlsError = client.getLastSSLError();
    snprintf(firebaseStatus, sizeof(firebaseStatus), "FB: %s %s %d",
             stage, tlsError ? "TLS" : "net", tlsError ? tlsError : status);
  } else if (!ok) {
    snprintf(firebaseStatus, sizeof(firebaseStatus), "FB: %s HTTP %d", stage, status);
    if (status == HTTP_CODE_BAD_REQUEST && url == FIREBASE_SIGN_IN) {
      JsonDocument error;
      if (!deserializeJson(error, http.getString())) {
        const char *message = error["error"]["message"] | "";
        if (!strcmp(message, "INVALID_LOGIN_CREDENTIALS") || !strcmp(message, "INVALID_PASSWORD") ||
            !strcmp(message, "EMAIL_NOT_FOUND") || !strcmp(message, "INVALID_EMAIL")) {
          strlcpy(firebaseStatus, "FB: Check login", sizeof(firebaseStatus));
        } else if (!strcmp(message, "OPERATION_NOT_ALLOWED")) {
          strlcpy(firebaseStatus, "FB: Enable password", sizeof(firebaseStatus));
        } else if (!strcmp(message, "USER_DISABLED")) {
          strlcpy(firebaseStatus, "FB: User disabled", sizeof(firebaseStatus));
        }
      }
    }
  }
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
  if (!firebaseRequest("Login", FIREBASE_SIGN_IN, "POST", body, &response)) return;
  const char *token = response["idToken"] | "";
  const char *expiresIn = response["expiresIn"] | "0";
  const unsigned long seconds = strtoul(expiresIn, nullptr, 10);
  if (!token[0] || seconds <= 60) {
    strlcpy(firebaseStatus, "FB: Login bad reply", sizeof(firebaseStatus));
    return;
  }
  strlcpy(firebaseStatus, "FB: Signed in", sizeof(firebaseStatus));
  firebaseToken = token;
  firebaseTokenLifetimeMs = (min(seconds, 3600UL) - 60) * 1000UL;
}

String firebaseUrl(const String &path) {
  return String(FIREBASE_DATABASE) + path + ".json?auth=" + firebaseToken;
}

void findFirebaseRoom(unsigned long now) {
  firebaseRoomAttemptMs = now;
  JsonDocument data;
  if (!firebaseRequest("Room", firebaseUrl("/device_auth/room101_id"), "GET", "", &data, true)) return;
  const char *id = data.as<const char *>();
  if (!id || !id[0] || strspn(id, "0123456789") != strlen(id)) {
    strlcpy(firebaseStatus, "FB: Check room ID", sizeof(firebaseStatus));
    return;
  }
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
    data["humidifier_mode"] = humidifierAutomatic ? "auto" : "manual";
  }
  String body;
  serializeJson(data, body);
  if (firebaseRequest("Send", firebaseUrl("/core/hardware_latest/" + firebaseRoom) + "&print=silent",
                      "PUT", body, nullptr)) {
    strlcpy(firebaseStatus, "FB: Reading sent", sizeof(firebaseStatus));
  }
}

void pollFirebaseHumidifier() {
  ensureHumidifierSession();
  JsonDocument command;
  const bool received = firebaseRequest("Mist", firebaseUrl("/core/humidifier_commands/" + firebaseRoom),
                                        "GET", "", &command, true);
  firebaseMistAttemptMs = millis();
  if (!received) return;
  const char *session = command["session"] | "";
  const bool automatic = command.isNull() || command["mode"] == "auto";
  applyHumidifierCommand((command["on"] == true) && !strcmp(session, humidifierSession), automatic);
}

void serviceFirebase(unsigned long now) {
  if (WiFi.status() != WL_CONNECTED) {
    strlcpy(firebaseStatus, "FB: WiFi offline", sizeof(firebaseStatus));
    return;
  }
  if (time(nullptr) < 1700000000) {
    strlcpy(firebaseStatus, "FB: Waiting for time", sizeof(firebaseStatus));
    return;
  }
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
    if (firebaseRequest("Limits", firebaseUrl("/core/thresholds"), "GET", "", &thresholds, true)) {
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
