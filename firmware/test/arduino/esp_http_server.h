#pragma once
#include <Arduino.h>
typedef void* httpd_handle_t;
typedef enum { HTTP_GET = 1, HTTP_POST = 3 } httpd_method_t;
struct httpd_req_t { char uri[513]; size_t content_len; };
typedef bool (*httpd_uri_match_func_t)(const char* reference, const char* uri, size_t size);
struct httpd_config_t { size_t stack_size; bool lru_purge_enable; httpd_uri_match_func_t uri_match_fn; };
struct httpd_uri_t { const char* uri; httpd_method_t method; esp_err_t (*handler)(httpd_req_t* r); void* user_ctx; };
#define HTTPD_DEFAULT_CONFIG() httpd_config_t()
#define HTTPD_RESP_USE_STRLEN -1
bool httpd_uri_match_wildcard(const char* reference, const char* uri, size_t size);
esp_err_t httpd_start(httpd_handle_t* handle, const httpd_config_t* config);
esp_err_t httpd_stop(httpd_handle_t handle);
esp_err_t httpd_register_uri_handler(httpd_handle_t handle, const httpd_uri_t* uri);
esp_err_t httpd_resp_set_status(httpd_req_t* r, const char* status);
esp_err_t httpd_resp_set_type(httpd_req_t* r, const char* type);
esp_err_t httpd_resp_set_hdr(httpd_req_t* r, const char* field, const char* value);
esp_err_t httpd_resp_send(httpd_req_t* r, const char* buffer, ssize_t size);
size_t httpd_req_get_url_query_len(httpd_req_t* r);
int httpd_req_recv(httpd_req_t* r, char* buffer, size_t size);
