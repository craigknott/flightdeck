#pragma once
#include "canvas.h"
#include "film.h"

bool panelStart();
void panelShow(Canvas& c, Dress* dress = nullptr);     // sends the rows that changed
void panelLight(int percent);  // 0 to 100
void panelVeil(int level);
