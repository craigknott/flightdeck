#undef FD_BLOOD_PICTURE
#define Feed StockFeed
#include "feed.cpp"

Canvas reference;
static StockFeed stock(reference);

void restartStock() { stock.restart(); }
int takeStock(const uint8_t* data, size_t size) { return stock.take(data, size); }
uint32_t stockPictures() { return stock.pictures; }
