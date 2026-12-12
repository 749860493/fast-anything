import java.util.ArrayList;
class Main {
    static int uniqueCount(int[] input) {
        var seen = new ArrayList<Integer>();
        for (int value : input) if (!seen.contains(value)) seen.add(value);
        return seen.size();
    }
    public static void main(String[] args) {
        int[] ids = new int[35000];
        for (int i=0; i<ids.length; i++) ids[i] = i*193 % 22100;
        System.out.println(uniqueCount(ids));
    }
}
