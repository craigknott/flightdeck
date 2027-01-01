#pragma once
#include <Arduino.h>
#define HTTPD_DEFAULT_CONFIG() {}
typedef void* httpd_handle_t;
enum httpd_method_t { HTTP_GET, HTTP_POST };
struct httpd_req_t {
  void* user_ctx;
  size_t content_len;
  bool query;
  std::string* body;
  const char* code;
  const char* cache;
  const char* mime;
};
struct httpd_uri_t {
  const char* uri;
  httpd_method_t method;
  int (*handler)(httpd_req_t*);
  void* user_ctx;
};
inline bool httpd_uri_match_wildcard(const char*, const char*, size_t) { return true; }
struct httpd_config_t {
  uint32_t stack_size;
  bool lru_purge_enable;
  decltype(&httpd_uri_match_wildcard) uri_match_fn;
};
int httpd_start(httpd_handle_t* server, const httpd_config_t* cfg);
int httpd_stop(httpd_handle_t server);
int httpd_register_uri_handler(httpd_handle_t server, const httpd_uri_t* route);
inline size_t httpd_req_get_url_query_len(httpd_req_t* req) { return req->query; }
int httpd_req_recv(httpd_req_t* req, char* out, size_t n);
inline int httpd_resp_set_status(httpd_req_t* req, const char* code) { req->code = code; return ESP_OK; }
inline int httpd_resp_set_type(httpd_req_t* req, const char* mime) { req->mime = mime; return ESP_OK; }
inline int httpd_resp_set_hdr(httpd_req_t* req, const char* key, const char* value) {
  if (!strcmp(key, "Cache-Control")) req->cache = value;
  return ESP_OK;
}
int httpd_resp_send(httpd_req_t* req, const char* bytes, size_t n);
