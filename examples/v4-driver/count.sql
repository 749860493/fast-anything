SELECT COUNT(*) AS customers
FROM customer AS c
WHERE EXISTS (
  SELECT 1 FROM purchase AS p
  WHERE c.id = p.customer_id
)
AND c.region = ?;
