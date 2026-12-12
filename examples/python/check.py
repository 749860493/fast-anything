from catalog import unique
assert unique([]) == []
assert unique([3, 5, 3, 2]) == [3, 5, 2]
assert unique([[1], [1], [2]]) == [[1], [2]]
assert unique(["a", "🎶", "a"]) == ["a", "🎶"]
