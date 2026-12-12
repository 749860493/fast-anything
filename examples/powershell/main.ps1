function Get-SquareSum([int]$Limit) {
    $total = [long]0
    for ($i = 0; $i -lt $Limit; $i++) { $total += [long]$i * $i }
    return $total
}
Get-SquareSum -Limit 1000000
