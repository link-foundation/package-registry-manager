//! Shared wire formats for registry timestamps.
use time::{format_description::well_known::Rfc3339, macros::format_description, OffsetDateTime};

pub(crate) fn parse(text: &str) -> Result<OffsetDateTime, time::error::Parse> {
    OffsetDateTime::parse(text, &Rfc3339)
}

/// crates.io expects UTC with exactly three fractional digits, including .000.
pub(crate) fn millis(date: OffsetDateTime) -> String {
    date.to_offset(time::UtcOffset::UTC)
        .format(format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
        ))
        .expect("UTC timestamp has all required components")
}

#[cfg(test)]
mod tests {
    use super::{millis, parse};

    #[test]
    fn converts_offsets_and_truncates_fractional_seconds() {
        let date = parse("2026-10-01T00:30:00.123999+01:00").unwrap();
        assert_eq!(millis(date), "2026-09-30T23:30:00.123Z");
        assert!(parse("2026-09-30").is_err());
    }
}
