func uniqueCount(_ ids: [Int]) -> Int {
    var seen = [Int]()
    for x in ids where !seen.contains(x) { seen.append(x) }
    return seen.count
}
let ids = (0..<32000).map { $0 * 97 % 25100 }
print(uniqueCount(ids))
