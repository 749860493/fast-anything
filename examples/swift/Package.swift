// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Catalog",
    targets: [.executableTarget(name: "Catalog", path: ".", exclude: ["fast.toml"], sources: ["main.swift"])]
)
