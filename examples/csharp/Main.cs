using System;
using System.Collections.Generic;

public static class Program {
    public static int UniqueCount(int[] ids) {
        var output = new List<int>();
        foreach (var id in ids) if (!output.Contains(id)) output.Add(id);
        return output.Count;
    }
    public static void Main() {
        var ids = new int[80000];
        for (int i=0; i<ids.Length; i++) ids[i]=i*193%52100;
        Console.WriteLine(UniqueCount(ids));
    }
}
