module Usage exposing (countAbove)


countAbove : List Int -> Int -> Int
countAbove readings limit =
    readings
        |> List.filter (\percent -> percent > limit)
        |> List.length
