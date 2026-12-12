fn unique_count(ids: &[i32]) -> usize {
    let mut seen = Vec::new();
    for x in ids {
        if !seen.contains(x) {
            seen.push(*x);
        }
    }
    seen.len()
}
fn main() {
    let ids: Vec<_> = (0..100_000).map(|i| (i * 97) % 70_000).collect();
    println!("{}", unique_count(&ids));
}
