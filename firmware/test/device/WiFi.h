#pragma once
#include <Arduino.h>

typedef enum {
  WL_IDLE_STATUS = 0,
  WL_NO_SSID_AVAIL = 1,
  WL_SCAN_COMPLETED = 2,
  WL_CONNECTED = 3,
  WL_CONNECT_FAILED = 4,
  WL_CONNECTION_LOST = 5,
  WL_DISCONNECTED = 6
} wl_status_t;
typedef enum { WIFI_STA = 1, WIFI_AP = 2, WIFI_AP_STA = 3 } wifi_mode_t;
typedef enum { WIFI_FAST_SCAN, WIFI_ALL_CHANNEL_SCAN } wifi_scan_method_t;
typedef enum { WIFI_CONNECT_AP_BY_SIGNAL, WIFI_CONNECT_AP_BY_SECURITY } wifi_sort_method_t;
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
struct arduino_event_t { arduino_event_id_t event_id; arduino_event_info_t event_info; };
typedef void (*WiFiEventSysCb)(arduino_event_t*);
typedef void (*WiFiEventFuncCb)(arduino_event_id_t, arduino_event_info_t);
enum { WIFI_AUTH_OPEN = 0 };

struct Wire;

class WiFiClient : public Print {
 public:
  WiFiClient() : wire(nullptr) {}
  WiFiClient(const WiFiClient&) = delete;
  WiFiClient& operator=(const WiFiClient&) = delete;
  ~WiFiClient() override;
  int connect(const char* host, uint16_t port, int32_t timeoutMs);
  size_t write(const uint8_t* data, size_t size) override;
  virtual void stop();
  virtual uint8_t connected();
  virtual int available();
  virtual int read();
  virtual int read(uint8_t* buffer, size_t size);
  int setNoDelay(bool on);

 protected:
  int dial(const char* address, const char* name, uint16_t port, int32_t timeoutMs, const char* kind);

 private:
  Wire* wire;
};

class WiFiClass {
  wifi_scan_method_t scan = WIFI_FAST_SCAN;
  wifi_sort_method_t sort = WIFI_CONNECT_AP_BY_SIGNAL;
  struct AccessPoint { int32_t channel; int8_t signal; };
  AccessPoint selected = {6, -58};

 public:
  void setScanMethod(wifi_scan_method_t method) { scan = method; }
  void setSortMethod(wifi_sort_method_t method) { sort = method; }
  wl_status_t status();
  wl_status_t begin(const char* ssid, const char* passphrase = nullptr);
  bool disconnect(bool wifioff = false, bool eraseap = false);
  bool mode(wifi_mode_t mode);
  void persistent(bool on);
  bool setHostname(const char* name);
  bool setSleep(bool on);
  int onEvent(WiFiEventFuncCb callback, arduino_event_id_t event = ARDUINO_EVENT_MAX);
  int onEvent(WiFiEventSysCb callback, arduino_event_id_t event = ARDUINO_EVENT_MAX);
  int hostByName(const char* name, IPAddress& address);
  IPAddress localIP();
  IPAddress subnetMask();
  String SSID();
  void setAutoReconnect(bool);
  void scanDelete();
  int scanNetworks(bool, bool, bool, uint32_t, uint8_t, const char*);
  int scanComplete() { return 2; }
  String SSID(int i);
  int RSSI(int i) { return i ? -61 : -47; }
  int encryptionType(int i) { return i ? 3 : WIFI_AUTH_OPEN; }
  void softAP(const char*, const char*, uint8_t, uint8_t, uint8_t);
  void softAPdisconnect(bool);
  IPAddress softAPIP() { return IPAddress(192, 168, 4, 1); }
  uint8_t softAPgetStationNum();
  int8_t RSSI();
  int32_t channel();
};
extern WiFiClass WiFi;
