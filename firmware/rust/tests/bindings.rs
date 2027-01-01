#![cfg(feature = "full")]

#[path = "../bindings.rs"]
mod bindings;

#[test]
fn generated_bindings_match_the_compiled_feature_and_share_all_calls() {
    let (rust, cpp) = bindings::generate(cfg!(feature = "bench"));
    assert_eq!(rust, include_str!(concat!(env!("OUT_DIR"), "/vendor.rs")));
    assert_eq!(
        cpp,
        include_str!(concat!(env!("OUT_DIR"), "/abi/vendor.cpp"))
    );
    let other = bindings::generate(!cfg!(feature = "bench"));
    let functions = |text: &str| {
        text.lines()
            .filter(|s| {
                s.starts_with("extern \"C\"") || s.starts_with("static_assert(std::is_same")
            })
            .map(String::from)
            .collect::<Vec<_>>()
    };
    assert_eq!(functions(&cpp), functions(&other.1));
    assert_eq!(
        rust.split_once("unsafe extern").unwrap().1,
        other.0.split_once("unsafe extern").unwrap().1
    );
    for call in functions(&cpp)
        .into_iter()
        .filter(|s| s.contains(" vendor_"))
    {
        let (_, body) = call.split_once(" noexcept { ").unwrap();
        assert!(
            !["for ", "while", "if ", "switch", "&&", "||", "?", "static "]
                .iter()
                .any(|s| body.contains(s)),
            "{call}"
        );
        assert_eq!(
            body.matches(';').count(),
            if body.starts_with("const String value = ") {
                2
            } else {
                1
            }
        );
    }
}
