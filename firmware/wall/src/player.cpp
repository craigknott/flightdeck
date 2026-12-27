#include "player.h"

constexpr uint32_t LATE_MOST = 60, LATE_FOR = 30000, HANDOVER = 2;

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

bool Player::ranOut(uint32_t now, bool linked) const {
  uint32_t t = epoch(now), until = feed.card.until;
  return knows && t >= until && t - until >= (linked ? HANDOVER : 0);
}

uint32_t Player::cardLeft(uint32_t now) const {
  if (!feed.local || !knows) return UINT32_MAX;
  uint32_t t = epoch(now), until = feed.card.until;
  return until > t ? until - t : 0;
}

Player::View Player::look(uint32_t now, bool linked, bool quiet) {
  if (feed.local && ranOut(now, linked)) { feed.drop(); own = true; }
  else if (feed.local || feed.pictures != pictures) own = false;
  pictures = feed.pictures;
  if (!feed.local) return quiet || (own && !feed.painting()) ? AWAY : SAME;
  if (!knows) { feed.gotCard = true; return AWAY; }
  if (feed.gotCard && ranOut(now, false)) return SAME;
  uint32_t t = local(now), page = feed.card.kind != Card::TIME ? 0 : feed.card.seconds ? t : t / 60;
  if (feed.gotCard || page != drawn) {
    feed.gotCard = false;
    drawn = page;
    drawCard(canvas, feed.card, t);
    feed.torn = false;
  }
  return SERVED;
}
