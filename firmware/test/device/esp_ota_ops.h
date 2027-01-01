#pragma once
#include <Arduino.h>
#include <esp_partition.h>
#define ESP_ERR_OTA_ROLLBACK_FAILED 0x1505
typedef enum {
  ESP_OTA_IMG_NEW = 0,
  ESP_OTA_IMG_PENDING_VERIFY = 1,
  ESP_OTA_IMG_VALID = 2,
  ESP_OTA_IMG_INVALID = 3,
  ESP_OTA_IMG_ABORTED = 4,
  ESP_OTA_IMG_UNDEFINED = -1
} esp_ota_img_states_t;
extern "C" const esp_partition_t* esp_ota_get_running_partition();
extern "C" uint8_t esp_ota_get_app_partition_count();
extern "C" esp_err_t esp_ota_get_state_partition(const esp_partition_t* partition, esp_ota_img_states_t* state);
extern "C" esp_err_t esp_ota_mark_app_valid_cancel_rollback();
extern "C" esp_err_t esp_ota_mark_app_invalid_rollback_and_reboot();
