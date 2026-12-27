#include "player.h"
#include "rules.h"

constexpr uint32_t LATE_MOST = 60, LATE_FOR = 30000;

void Player::keep(uint32_t now) {
  uint32_t passed = (now - at) / 1000;
  base += passed;
  at += passed * 1000;
}

void Player::hear(uint32_t said, uint32_t now) {
  keep(now);
  uint32_t behind = knows && base > said ? base - said : 0;
  if (behind > 1 && behind <= LATE_MOST) {
    if (!lag) lagsSince = now;
    if (!lag || behind < lag) lag = behind;
    if (now - lagsSince < LATE_FOR) return;
    base -= lag;
    lag = 0;
    return;
  }
  lag = 0;
  if (knows && base >= said && behind <= 1) return;
  base = said;
  at = now;
  knows = true;
}

bool Player::spent(uint32_t now, bool linked) const {
  uint32_t t = epoch(now), wait = linked ? HANDOVER : 0;
  return (expires && knows && t >= ends && t - ends >= wait) || (late && now - lateAt >= wait * 1000);
}

uint32_t Player::cardLeft(uint32_t now) const {
  uint32_t t = epoch(now);
  if (!expires && !late) return UINT32_MAX;
  return !late && ends > t ? ends - t : 0;
}

Player::View Player::look(uint32_t now, bool linked, bool quiet) {
  if (feed.pictures != pictures) put(PAGE);
  pictures = feed.pictures;
  if (feed.local && !knows) { feed.gotCard = true; put(CLOCK); return AWAY; }
  uint32_t until = feed.card.until;
  bool undrawn = feed.gotCard && (feed.local || feed.replacing()), over = knows && epoch(now) >= until;
  if (undrawn && over && !late) { late = true; lateAt = now; }
  if (undrawn && !over && feed.replacing()) { ends = expires && ends < until ? ends : until; expires = true; }
  if (feed.local && (undrawn ? !over : !spent(now, linked))) {
    put(PAGE);
    expires = true; ends = until;
    uint32_t t = local(now), page = feed.card.kind != Card::TIME ? 0 : feed.card.seconds ? t : t / 60;
    if (feed.gotCard || page != drawn) {
      feed.gotCard = false;
      drawn = page;
      drawCard(canvas, feed.card, t);
      feed.torn = false;
    }
    return SERVED;
  }
  bool gone = !feed.painting() && spent(now, linked);
  if (gone) feed.drop();
  if (!gone && !quiet && (panel != CLOCK || feed.painting())) return SAME;
  put(CLOCK);
  return AWAY;
}
