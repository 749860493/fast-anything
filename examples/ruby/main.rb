def unique(values)
  seen = []
  values.each do |value|
    seen << value unless seen.include?(value)
  end
  seen
end

ids = Array.new(6500) { |i| (i * 193) % 3100 }
puts 10.times.sum { unique(ids).sum }
