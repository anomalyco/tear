//! `cx.collect` and friends take any string-like label (`impl AsRef<str>`), so a tag built at
//! runtime compiles without a borrow and existing `&str` callers are unchanged (§8.3).

use tear_pbt::prelude::*;
use tear_pbt::ReportStatus;

#[test]
fn labels_accept_string_string_reference_and_str() {
    let owned = String::from("owned");
    let category = String::from("parity");
    let report = property(gen::constant(0u8), |cx, v: u8| {
        cx.collect(owned.clone()); // String
        cx.collect(&owned); // &String
        cx.collect("literal"); // &str
        cx.collect_in(&category, owned.clone()); // &String category, String tag
        cx.collect_in("extra", "tag"); // both &str, unchanged
        cx.target(f64::from(v), owned.clone()); // String label
    })
    .seed(1)
    .runs(3)
    .failure_dir("none")
    .check();

    assert_eq!(report.status, ReportStatus::Passed);
    let mut events: Vec<(String, String, usize)> = report
        .statistics
        .iter()
        .map(|s| (s.category.clone(), s.tag.clone(), s.runs))
        .collect();
    events.sort();
    assert_eq!(
        events,
        [
            ("events".to_string(), "literal".to_string(), 3),
            ("events".to_string(), "owned".to_string(), 3),
            ("extra".to_string(), "tag".to_string(), 3),
            ("parity".to_string(), "owned".to_string(), 3),
        ]
    );
    assert_eq!(report.targets.len(), 1);
    assert_eq!(report.targets[0].label, "owned");
}
