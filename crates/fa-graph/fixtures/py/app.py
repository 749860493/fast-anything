import shop
from shop import orders
from shop.orders import Cart as ShoppingCart, checkout
import shop.pricing


def main():
    cart = ShoppingCart("ann")
    cart.add(None)
    orders.parse("{}")
    shop.pricing.tax(3)
    return checkout(cart)
