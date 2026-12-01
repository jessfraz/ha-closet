//! Explicit application time, injectable at transport and operation boundaries.

use std::{
    cmp::Ordering,
    fmt,
    ops::{Add, AddAssign, Sub, SubAssign},
    str::FromStr,
};

use jiff::{
    SignedDuration, Timestamp,
    civil::{Date, DateTime},
    fmt::temporal::DateTimePrinter,
    tz::{AmbiguousOffset, Offset, TimeZone},
};
use schemars::{
    JsonSchema,
    r#gen::SchemaGenerator,
    schema::{InstanceType, Schema, SchemaObject},
};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// An instant in UTC with the existing JSON and SQLite timestamp formats.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct UtcTimestamp {
    timestamp: Timestamp,
    // Jiff uses POSIX time. Keep RFC 3339 leap seconds from existing backups
    // so parsing and serializing does not change historical request hashes.
    leap_second: bool,
}

const NANOS_PER_SECOND: i128 = 1_000_000_000;

impl UtcTimestamp {
    pub const UNIX_EPOCH: Self = Self::from_timestamp(Timestamp::UNIX_EPOCH);

    const fn from_timestamp(timestamp: Timestamp) -> Self {
        Self {
            timestamp,
            leap_second: false,
        }
    }

    pub fn now() -> Self {
        Self::from_timestamp(Timestamp::now())
    }

    pub fn utc_date(self) -> Date {
        self.local_date(&TimeZone::UTC)
    }

    pub(crate) fn local_date(self, timezone: &TimeZone) -> Date {
        timezone.to_datetime(self.timestamp).date()
    }

    pub(crate) fn from_microsecond(value: i64) -> Result<Self, jiff::Error> {
        Timestamp::from_microsecond(value).map(Self::from_timestamp)
    }

    pub(crate) fn as_microsecond(self) -> i64 {
        self.timestamp.as_microsecond() - i64::from(self.timestamp.subsec_nanosecond() % 1_000 < 0)
            + i64::from(self.leap_second) * 1_000_000
    }

    #[cfg(test)]
    pub(crate) fn as_millisecond(self) -> i64 {
        self.timestamp.as_millisecond()
            - i64::from(self.timestamp.subsec_nanosecond() % 1_000_000 < 0)
            + i64::from(self.leap_second) * 1_000
    }

    fn whole_second(self) -> i64 {
        self.timestamp.as_second() - i64::from(self.timestamp.subsec_nanosecond() < 0)
    }

    fn checked_shift(self, nanoseconds: i128) -> Result<Self, jiff::Error> {
        let start = self.timestamp.as_nanosecond();
        let mut next = start + nanoseconds;
        let mut leap_second = false;
        if self.leap_second {
            let second = start.div_euclid(NANOS_PER_SECOND) * NANOS_PER_SECOND;
            if next < second {
                next += NANOS_PER_SECOND;
            } else if next < second + NANOS_PER_SECOND {
                leap_second = true;
            }
        }
        Timestamp::from_nanosecond(next).map(|timestamp| Self {
            timestamp,
            leap_second,
        })
    }

    fn bounded_shift(self, nanoseconds: i128) -> Self {
        self.checked_shift(nanoseconds).unwrap_or_else(|_| {
            Self::from_timestamp(if nanoseconds < 0 {
                Timestamp::MIN
            } else {
                Timestamp::MAX
            })
        })
    }

    pub(crate) fn checked_sub(self, duration: SignedDuration) -> Result<Self, jiff::Error> {
        self.checked_shift(-duration.as_nanos())
    }

    pub fn duration_since(self, earlier: Self) -> SignedDuration {
        let duration = self.timestamp.duration_since(earlier.timestamp);
        if !self.leap_second && !earlier.leap_second {
            return duration;
        }
        // Historical elapsed time was calculated as days plus time-of-day.
        let seconds = self.whole_second().rem_euclid(86_400);
        let earlier_seconds = earlier.whole_second().rem_euclid(86_400);
        let added = self.leap_second && seconds >= earlier_seconds;
        let subtracted = earlier.leap_second && seconds <= earlier_seconds;
        duration + SignedDuration::from_secs(i64::from(added) - i64::from(subtracted))
    }

    pub fn to_rfc3339(self) -> String {
        let text = self
            .printer()
            .timestamp_with_offset_to_string(&self.timestamp, Offset::UTC);
        self.restore_leap_second(text)
    }

    fn printer(self) -> DateTimePrinter {
        // Existing timestamps use full milliseconds, microseconds, or nanoseconds.
        let nanos = self.timestamp.subsec_nanosecond();
        let precision = if nanos == 0 {
            0
        } else if nanos % 1_000_000 == 0 {
            3
        } else if nanos % 1_000 == 0 {
            6
        } else {
            9
        };
        DateTimePrinter::new().precision(Some(precision))
    }

    fn restore_leap_second(self, mut text: String) -> String {
        if self.leap_second
            && let Some(separator) = text.find('T')
        {
            let seconds = separator + 7..separator + 9;
            if text.get(seconds.clone()) == Some("59") {
                text.replace_range(seconds, "60");
            }
        }
        text
    }
}

impl FromStr for UtcTimestamp {
    type Err = jiff::Error;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let timestamp = text.parse()?;
        let leap_second = text
            .split_once(['T', 't', ' '])
            .and_then(|(_, time)| time.get(6..8))
            == Some("60");
        Ok(Self {
            timestamp,
            leap_second,
        })
    }
}

impl Ord for UtcTimestamp {
    fn cmp(&self, other: &Self) -> Ordering {
        if self.leap_second == other.leap_second {
            return self.timestamp.cmp(&other.timestamp);
        }
        self.whole_second()
            .cmp(&other.whole_second())
            .then(self.leap_second.cmp(&other.leap_second))
    }
}

impl PartialOrd for UtcTimestamp {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for UtcTimestamp {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = self.printer().timestamp_to_string(&self.timestamp);
        formatter.write_str(&self.restore_leap_second(text))
    }
}

impl Serialize for UtcTimestamp {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for UtcTimestamp {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer)?
            .parse()
            .map_err(|_| serde::de::Error::custom("invalid UTC timestamp"))
    }
}

impl Add<SignedDuration> for UtcTimestamp {
    type Output = Self;

    fn add(self, duration: SignedDuration) -> Self {
        self.bounded_shift(duration.as_nanos())
    }
}

impl Sub<SignedDuration> for UtcTimestamp {
    type Output = Self;

    fn sub(self, duration: SignedDuration) -> Self {
        self.bounded_shift(-duration.as_nanos())
    }
}

impl AddAssign<SignedDuration> for UtcTimestamp {
    fn add_assign(&mut self, duration: SignedDuration) {
        *self = *self + duration;
    }
}

impl SubAssign<SignedDuration> for UtcTimestamp {
    fn sub_assign(&mut self, duration: SignedDuration) {
        *self = *self - duration;
    }
}

impl Sub for UtcTimestamp {
    type Output = SignedDuration;

    fn sub(self, earlier: Self) -> SignedDuration {
        self.duration_since(earlier)
    }
}

impl JsonSchema for UtcTimestamp {
    fn is_referenceable() -> bool {
        false
    }

    fn schema_name() -> String {
        "DateTime".into()
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        formatted_string_schema("date-time")
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(transparent)]
pub struct CalendarDate(Date);

impl From<Date> for CalendarDate {
    fn from(date: Date) -> Self {
        Self(date)
    }
}

impl fmt::Display for CalendarDate {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

impl JsonSchema for CalendarDate {
    fn is_referenceable() -> bool {
        false
    }

    fn schema_name() -> String {
        "NaiveDate".into()
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        formatted_string_schema("date")
    }
}

fn formatted_string_schema(format: &str) -> Schema {
    SchemaObject {
        instance_type: Some(InstanceType::String.into()),
        format: Some(format.to_owned()),
        ..Default::default()
    }
    .into()
}

/// Select the earlier instant on a fold and skip nonexistent clock times.
pub(crate) fn earliest_local_time(timezone: &TimeZone, local: DateTime) -> Option<UtcTimestamp> {
    let candidate = timezone.to_ambiguous_timestamp(local);
    if matches!(candidate.offset(), AmbiguousOffset::Gap { .. }) {
        return None;
    }
    candidate.earlier().ok().map(UtcTimestamp::from_timestamp)
}

pub trait Clock: Send + Sync {
    fn now(&self) -> UtcTimestamp;
}

#[derive(Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> UtcTimestamp {
        UtcTimestamp::now()
    }
}

#[cfg(test)]
mod tests {
    use jiff::{SignedDuration, civil::date, tz::TimeZone};

    use crate::clock::{UtcTimestamp, earliest_local_time};

    #[test]
    fn timestamp_preserves_legacy_json_and_sqlite_formats() {
        for (text, utc) in [
            ("2026-01-02T03:04:05+02:00", "2026-01-02T01:04:05"),
            ("2026-01-02T03:04:05.1+02:00", "2026-01-02T01:04:05.100"),
            (
                "2026-01-02T03:04:05.1234+02:00",
                "2026-01-02T01:04:05.123400",
            ),
            (
                "1969-12-31T23:59:59.999999999Z",
                "1969-12-31T23:59:59.999999999",
            ),
        ] {
            let timestamp: UtcTimestamp = serde_json::from_str(&format!("\"{text}\"")).unwrap();
            assert_eq!(
                serde_json::to_string(&timestamp).unwrap(),
                format!("\"{utc}Z\"")
            );
            assert_eq!(timestamp.to_rfc3339(), format!("{utc}+00:00"));
            assert_eq!(
                timestamp.to_rfc3339().parse::<UtcTimestamp>().unwrap(),
                timestamp
            );
        }
        let before_epoch: UtcTimestamp = "1969-12-31T23:59:59.999999999Z".parse().unwrap();
        assert_eq!(before_epoch.as_microsecond(), -1);
        assert_eq!(before_epoch.as_millisecond(), -1);
    }

    #[test]
    fn historical_leap_seconds_roundtrip_and_remain_ordered() {
        let before: UtcTimestamp = "2016-12-31T23:59:59.999Z".parse().unwrap();
        let leap: UtcTimestamp = serde_json::from_str(r#""2016-12-31T23:59:60.125Z""#).unwrap();
        let after: UtcTimestamp = "2017-01-01T00:00:00Z".parse().unwrap();
        assert_eq!(
            serde_json::to_string(&leap).unwrap(),
            r#""2016-12-31T23:59:60.125Z""#
        );
        assert_eq!(leap.to_rfc3339(), "2016-12-31T23:59:60.125+00:00");
        assert_eq!(leap.to_rfc3339().parse::<UtcTimestamp>().unwrap(), leap);
        assert!(before < leap && leap < after);
        assert_eq!(leap - before, SignedDuration::from_millis(126));
        assert_eq!(after - leap, SignedDuration::from_millis(-125));
        assert_eq!(leap + SignedDuration::from_millis(875), after);
        assert_eq!(leap - SignedDuration::from_millis(126), before);
    }

    #[test]
    fn local_time_rejects_gaps_and_chooses_the_earlier_fold() {
        let zone = TimeZone::get("America/New_York").unwrap();
        assert!(earliest_local_time(&zone, date(2026, 3, 8).at(2, 30, 0, 0)).is_none());
        assert_eq!(
            earliest_local_time(&zone, date(2026, 11, 1).at(1, 30, 0, 0)),
            Some("2026-11-01T05:30:00Z".parse().unwrap())
        );
    }
}
