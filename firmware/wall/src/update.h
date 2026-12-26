#pragma once
#include <Arduino.h>
#include "canvas.h"

void updateBoot();                                              // call first: notices an update that was taken back
bool updateWorks();                                             // the server is heard and its picture is up: after a while, keep this firmware
bool updateOnTrial();
void updateMind();                                              // new firmware that doesn't hear the server goes back to the old one
bool updateWanted(const char* offer);                           // is this something new to us?
void updateInstall(const char* offer, Canvas& c, const String& url);   // gets it from the server and restarts the wall
