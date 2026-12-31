#pragma once
#include <Arduino.h>

typedef enum { WL_IDLE_STATUS, WL_CONNECTED, WL_DISCONNECTED } wl_status_t;
typedef enum { WIFI_STA = 1, WIFI_AP = 2, WIFI_AP_STA = 3 } wifi_mode_t;
typedef enum { WIFI_FAST_SCAN, WIFI_ALL_CHANNEL_SCAN } wifi_scan_method_t;
typedef enum { WIFI_CONNECT_AP_BY_SIGNAL, WIFI_CONNECT_AP_BY_SECURITY } wifi_sort_method_t;
typedef enum { WIFI_AUTH_OPEN, WIFI_AUTH_WPA2_PSK } wifi_auth_mode_t;
enum {
  WIFI_REASON_AUTH_EXPIRE = 2,
  WIFI_REASON_ASSOC_LEAVE = 8,
  WIFI_REASON_MIC_FAILURE = 14,
  WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT = 15,
  WIFI_REASON_BEACON_TIMEOUT = 200,
  WIFI_REASON_NO_AP_FOUND = 201,
  WIFI_REASON_AUTH_FAIL = 202,
  WIFI_REASON_HANDSHAKE_TIMEOUT = 204
};
#define WIFI_SCAN_RUNNING (-1)

typedef enum {
  ARDUINO_EVENT_WIFI_STA_GOT_IP,
  ARDUINO_EVENT_WIFI_STA_DISCONNECTED,
  ARDUINO_EVENT_WIFI_AP_START,
  ARDUINO_EVENT_WIFI_AP_STOP,
  ARDUINO_EVENT_WIFI_AP_STACONNECTED,
  ARDUINO_EVENT_WIFI_AP_STADISCONNECTED,
  ARDUINO_EVENT_WIFI_AP_STAIPASSIGNED,
  ARDUINO_EVENT_MAX
} arduino_event_id_t;
typedef union { struct { uint8_t reason; } wifi_sta_disconnected; } arduino_event_info_t;
typedef void (*WiFiEventSysCb)(arduino_event_id_t event, arduino_event_info_t info);

class WiFiClient : public Stream {
 public:
  int connect(const char* host, uint16_t port, int32_t timeoutMs);
  void stop();
  uint8_t connected();
  int available();
  int read();
  int read(uint8_t* buffer, size_t size);
  size_t write(const uint8_t* data, size_t size);
  int setNoDelay(bool on);
};

class WiFiClass {
 public:
  wl_status_t status();
  wl_status_t begin(const char* ssid, const char* passphrase = nullptr);
  bool disconnect(bool wifioff = false, bool eraseap = false);
  bool mode(wifi_mode_t mode);
  void persistent(bool on);
  bool setHostname(const char* name);
  bool setSleep(bool on);
  void setScanMethod(wifi_scan_method_t method);
  void setSortMethod(wifi_sort_method_t method);
  bool setAutoReconnect(bool on);
  int onEvent(WiFiEventSysCb callback, arduino_event_id_t event = ARDUINO_EVENT_MAX);
  int hostByName(const char* name, IPAddress& address);
  IPAddress localIP();
  IPAddress subnetMask();
  IPAddress softAPIP();
  String SSID();
  String SSID(uint8_t index);
  int8_t RSSI();
  int32_t RSSI(uint8_t index);
  int32_t channel();
  wifi_auth_mode_t encryptionType(uint8_t index);
  int16_t scanNetworks(bool async = false, bool hidden = false, bool passive = false, uint32_t msPerChannel = 300, uint8_t channel = 0, const char* ssid = nullptr);
  int16_t scanComplete();
  void scanDelete();
  bool softAP(const char* ssid, const char* passphrase = nullptr, int channel = 1, int hidden = 0, int most = 4);
  bool softAPdisconnect(bool wifioff = false);
  uint8_t softAPgetStationNum();
};
extern WiFiClass WiFi;
