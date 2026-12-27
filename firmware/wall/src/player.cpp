#include "player.h"

void Player::keep(uint32_t now) {
  uint32_t passed = (now - at) / 1000;
  base += passed;
  at += passed * 1000;
}

void Player::hear(uint32_t said, uint32_t now) {
  keep(now);
  if (knows && base >= said && base - said <= 1) return;
  base = said;
  at = now;
  knows = true;
}

Player::View Player::look(uint32_t now, bool quiet) {
  if (!feed.local) return quiet ? AWAY : SAME;
  if (!knows || epoch(now) >= feed.card.until) {
    feed.gotCard = true;
    return AWAY;
  }
  uint32_t t = local(now), page = feed.card.kind != Card::TIME ? 0 : feed.card.seconds ? t : t / 60;
  if (feed.gotCard || page != drawn) {
    feed.gotCard = false;
    drawn = page;
    drawCard(canvas, feed.card, t);
    feed.torn = false;
  }
  return SERVED;
}
