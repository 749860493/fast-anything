package main

import "fmt"

func unique(values []int) []int {
	var output []int
	for _, x := range values {
		found := false
		for _, y := range output {
			if x == y {
				found = true
				break
			}
		}
		if !found {
			output = append(output, x)
		}
	}
	return output
}

func main() {
	ids := make([]int, 8000)
	for i := range ids {
		ids[i] = i * 193 % 4100
	}
	result := 0
	for i := 0; i < 50; i++ {
		result += len(unique(ids))
	}
	fmt.Println(result)
}
