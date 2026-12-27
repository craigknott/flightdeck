#pragma once
#include <Arduino.h>
#include <WiFi.h>

constexpr int FOUND_MOST = 3;

int netOpen(WiFiClient& net, const String& address, const char* path, int ms, long* length = nullptr);
int netGet(const String& address, const char* path, String* body = nullptr, size_t most = 0, int ms = 1500);
int netFind(String found[FOUND_MOST], void (*meanwhile)());
