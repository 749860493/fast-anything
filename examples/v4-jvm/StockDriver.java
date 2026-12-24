import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

public final class StockDriver {
    private static final int[][] SHIFTS = {{120, 9, 12}, {75, 18, 7}, {63, 4, 12}};

    // The coordinator sends one compact JSON array of integer quantities per line.
    private static int[] parse(String line) {
        if (!line.startsWith("[") || !line.endsWith("]") || line.length() > 22)
            throw new IllegalArgumentException("Expected a shift");
        String[] parts = line.substring(1, line.length() - 1).split(",", -1);
        if (parts.length != 3) throw new IllegalArgumentException("Expected three quantities");
        int[] args = new int[3];
        for (int i = 0; i < args.length; i++) {
            if (!parts[i].matches("0|[1-9][0-9]{0,5}")) throw new IllegalArgumentException("Invalid quantity");
            args[i] = Integer.parseInt(parts[i]);
        }
        return args;
    }

    private static int call(int[] args, boolean record, boolean replay) {
        int value = Stock.afterShift(args[0], args[1], args[2]);
        if (record || replay) {
            String array = Arrays.toString(args);
            String before = record ? "\"args\":" + array + "," : "";
            System.out.println("{" + before + "\"value\":" + value + ",\"after\":" + array + "}");
        }
        return value;
    }

    public static void main(String[] args) throws Exception {
        String mode = System.getenv("FAST_ANYTHING_MODE");
        if ("replay".equals(mode)) {
            BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
            for (String line; (line = in.readLine()) != null;) call(parse(line), false, true);
            return;
        }
        boolean record = "record".equals(mode);
        int total = 0;
        for (int[] shift : SHIFTS) total += call(shift, record, false);
        if (!record) System.out.println(total);
    }
}
