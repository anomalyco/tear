//! Custom profile registration and the per-property budget builders (§5.2, §12.1).

use tear_pbt_core::runner::EnvOverrides;
use tear_pbt_core::{
    encode_token, gen, lookup_profile, prop_assert, property, register_profile, ChoiceAtom,
    PlainTape, Profile, RunEnv,
};

fn custom(name: &str, max_runs: usize) -> Profile {
    Profile {
        name: name.to_owned(),
        max_runs,
        ..Profile::pr_plain()
    }
}

#[test]
fn registered_profile_resolves_by_name_and_builtins_stay_builtin() {
    assert!(lookup_profile("core-registry").is_none());
    register_profile(custom("core-registry", 7));

    let found = Profile::from_name_plain(" core-registry ").expect("registered profile");
    assert_eq!(found.name, "core-registry");
    assert_eq!(found.max_runs, 7);
    assert_eq!(lookup_profile("core-registry").unwrap().max_runs, 7);

    // Built-in names resolve before the registry, as in TypeScript and Swift.
    register_profile(custom("pr", 1));
    assert_eq!(lookup_profile("pr").unwrap().max_runs, 100);

    let unknown = Profile::from_name_plain("core-missing").unwrap_err();
    assert!(unknown.contains("registered custom profile"), "{unknown}");
}

#[test]
fn profile_name_and_budget_builders_apply_to_the_run() {
    register_profile(custom("core-budget", 5));
    let run = |runs: Option<usize>| {
        let prop = property(gen::u8_range(0..=10), |_cx, _n| {}).profile_name("core-budget");
        let prop = match runs {
            Some(n) => prop.runs(n),
            None => prop,
        };
        prop.seed(1).check()
    };
    assert_eq!(run(None).runs, 5, "the registered profile's run count");
    assert_eq!(
        run(Some(4)).runs,
        4,
        "a per-property run count overrides it"
    );

    let err = property(gen::i64_range(0..=1000), |_cx, x| {
        prop_assert!(x < 10, "x={x}");
    })
    .max_shrink_stalls(0)
    .seed(1)
    .run()
    .expect_err("the property fails");
    assert_eq!(
        err.shrink_trials, 0,
        "no shrink budget means no shrink trials"
    );
    assert_eq!(err.minimal_atoms, err.initial_atoms);

    let err = property(gen::constant("abcdefghij".to_owned()), |_cx, _v| {
        prop_assert!(false, "always fails");
    })
    .max_value_chars(4)
    .seed(1)
    .run()
    .expect_err("the property fails");
    assert_eq!(err.max_value_chars, 4);
    assert!(
        err.format_canonical().contains("more characters"),
        "{}",
        err.format_canonical()
    );
}

#[test]
fn arbitrary_valid_tokens_replay_under_the_replay_profile_whatever_the_names() {
    struct ReplayEnv(EnvOverrides);
    impl RunEnv for ReplayEnv {
        fn overrides(&mut self) -> Result<EnvOverrides, String> {
            Ok(self.0.clone())
        }
    }

    fn name() -> tear_pbt_core::Gen<String> {
        gen::one_of([
            gen::constant("pr".to_owned()),
            gen::constant("replay".to_owned()),
            gen::constant("core-no-such-profile".to_owned()),
            gen::string(),
        ])
    }

    let cases = gen::tuple((
        gen::u64_range(0..=u64::MAX),
        gen::u8_range(0..=255),
        name(),
        name(),
    ));
    property(cases, |_cx, (seed, value, env_name, prop_name)| {
        let token = encode_token(
            seed,
            &PlainTape::new(vec![ChoiceAtom::new(u64::from(value), 256, 0)], Vec::new()),
        );
        let mut env = ReplayEnv(EnvOverrides {
            profile_name: Some(env_name.clone()),
            replay_token: Some(token),
            ..EnvOverrides::default()
        });
        let failure = property(gen::u8_range(0..=255), move |_cx, x| {
            prop_assert!(x != value, "drew the token's failing value {value}");
        })
        .id("replay-profile-property")
        .profile_name(prop_name.as_str())
        .run_in(&mut env)
        .expect_err("the token's value fails the property");

        assert_eq!(failure.outcome_label, "AssertionFailed");
        assert_eq!(
            failure.master_seed, seed,
            "PBT_REPLAY's token seed is the campaign seed (PBT_PROFILE={env_name:?}, property profile={prop_name:?})"
        );
        let report = failure.property_report.expect("a property report");
        assert_eq!(report.seed, seed);
        assert_eq!(report.runs, 0, "only the token ran; no exploration ran");
        assert_eq!(failure.shrink_trials, 0, "the replay profile does not shrink");
        let want = value.to_string();
        assert_eq!(failure.minimal_counterexample.as_deref(), Some(want.as_str()));
    })
    .seed(1)
    .runs(20)
    .failure_dir("none")
    .check();
}

#[test]
fn unknown_profile_name_is_a_usage_failure_not_a_panic() {
    let err = property(gen::u8_range(0..=10), |_cx, _n| {})
        .profile_name("core-no-such-profile")
        .seed(1)
        .run()
        .expect_err("an unknown profile fails the run");
    assert_eq!(err.outcome_label, "InvalidProfile");
    assert!(
        err.message
            .contains("unknown PBT_PROFILE 'core-no-such-profile'"),
        "{}",
        err.message
    );
}
