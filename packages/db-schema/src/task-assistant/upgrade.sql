INSERT INTO task_assistant_operation(
  id,batch_id,request_id,tool_name,request_hash,request_json,conversation_key,
  status,phase,before_json,after_json,result_json,error_json,create_time,update_time,undo_until
)
SELECT id,batch_id,request_id,tool_name,request_hash,request_json,conversation_key,
  status,phase,before_json,after_json,result_json,error_json,create_time,update_time,undo_until
FROM task_assistant_operation_legacy;
DROP TABLE task_assistant_operation_legacy;
