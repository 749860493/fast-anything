//! Dedicated profiler subprocess. Accepts one argv vector in the private checkout.
fn main() -> anyhow::Result<()> {
    let argv: Vec<String> = serde_json::from_reader(std::io::stdin().lock())?;
    println!("{}", fa_profiles::measure_command(argv)?);
    Ok(())
}
