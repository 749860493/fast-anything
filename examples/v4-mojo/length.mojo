from std.io import RawFileDescriptor


def encoded_length(byte_count: Int) -> Int:
    return 4 * ((byte_count + 2) // 3)


def main() raises:
    var source = RawFileDescriptor(0)
    var buffer = Array[Byte, 4096](fill=0)
    var total = 0
    while True:
        var size = source.read_bytes(buffer)
        if size == 0:
            break
        total += size
    print(encoded_length(total))
