#include <iostream>
#include <vector>

int unique_count(const std::vector<int>& ids) {
    std::vector<int> seen;
    for (int id : ids) {
        bool found = false;
        for (int prior : seen) if (prior == id) { found = true; break; }
        if (!found) seen.push_back(id);
    }
    return static_cast<int>(seen.size());
}
int main() {
    std::vector<int> ids;
    for (int i=0; i<48000; ++i) ids.push_back(i * 193 % 30500);
    std::cout << unique_count(ids) << '\n';
}
