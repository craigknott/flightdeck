const radians = Math.PI / 180;

export function sunElevation(when: Date, latitude: number, longitude: number): number {
  const days = when.getTime() / 86_400_000 - 10_957.5;
  const meanLongitude = 280.46 + 0.9856474 * days;
  const anomaly = (357.528 + 0.9856003 * days) * radians;
  const ecliptic = (meanLongitude + 1.915 * Math.sin(anomaly) + 0.02 * Math.sin(2 * anomaly)) * radians;
  const tilt = (23.439 - 0.0000004 * days) * radians;
  const ascension = Math.atan2(Math.cos(tilt) * Math.sin(ecliptic), Math.cos(ecliptic)) / radians;
  const declination = Math.asin(Math.sin(tilt) * Math.sin(ecliptic));
  const sidereal = 280.46061837 + 360.98564736629 * days;
  const hourAngle = (sidereal + longitude - ascension) * radians;
  const height =
    Math.sin(latitude * radians) * Math.sin(declination) +
    Math.cos(latitude * radians) * Math.cos(declination) * Math.cos(hourAngle);
  return Math.asin(Math.min(1, Math.max(-1, height))) / radians;
}

export const isSunUp = (when: Date, latitude: number, longitude: number): boolean =>
  sunElevation(when, latitude, longitude) > -0.833;
